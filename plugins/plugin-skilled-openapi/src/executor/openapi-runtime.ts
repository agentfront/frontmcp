// file: plugins/plugin-skilled-openapi/src/executor/openapi-runtime.ts
//
// Thin runtime wrapper around `@frontmcp/adapter-openapi`'s `buildRequest`
// and `parseResponse`. We DO NOT reinvent path interpolation, header injection
// defenses, body building, or response parsing — those exist in the adapter
// and in `mcp-from-openapi`, whose request builder it uses.
//
// What this module adds on top of the adapter:
//   1. Projection from our `OperationDescriptor` to the upstream `McpOpenAPITool`
//      shape that buildRequest expects.
//   2. Direct `SecurityContext` construction from our `AuthBinding` + the
//      credential the resolver gives for the binding's `vaultRef` and the caller.
//      (We bypass the adapter's `createSecurityContextFromAuth`: a bundle names
//      its credential by `vaultRef`, not by the spec's security scheme.)
//   3. Layered SSRF defenses (post-DNS IP blocklist + cloud metadata host
//      block) on top of the adapter's `validateBaseUrl`.

import {
  buildRequest,
  encodeBody,
  isReservedHeader,
  parseResponse,
  type HTTPMethod,
  type McpOpenAPITool,
  type SecurityResolver as McpSecurityResolver,
  type ParameterMapper,
  type SecurityContext,
} from '@frontmcp/adapter-openapi';
import { PublicMcpError, toMcpError, ToolCredentialsRequiredError, type FrontMcpLogger } from '@frontmcp/sdk';
import type { AuthBinding } from '@frontmcp/skill-bundles';
import {
  classifyIpAddress,
  isEdgeRuntime,
  isRedirectResponse,
  pinnedFetch,
  ReceivedBytes,
  type PinnedFetch,
} from '@frontmcp/utils';

import type { HiddenOpEntry } from '../registry/hidden-op.registry';
import type { OutboundOptions } from '../skilled-openapi.types';
import { callerTokenOf, callerTokenRefusal } from './caller-token';
import type { CallerAuthInfo, CredentialResolver } from './credential-resolver';
import { proxiedFetch } from './egress-proxy';
import { withHostConcurrency } from './host-concurrency';
import { checkOutboundUrl, type SsrfCheckResult } from './ssrf-guard';

/** Caller-supplied input. Flat keys match `mapper[].inputKey`. */
export type OperationInput = Record<string, unknown>;

export interface ExecutionResult {
  ok: boolean;
  status: number;
  data: unknown;
  contentType?: string;
  error?: string;
  /** What production tells the caller where `error` names internal details, such as an address or a resolver's error. */
  publicError?: string;
  responseBytes: number;
}

/** The credentials for one request, and the caller's own token when they are that token. */
interface ResolvedAuth {
  context: SecurityContext;
  /** The caller's token, when a `passthroughCallerToken` binding forwards it; it must cover the request URL. */
  forwardedCallerToken?: string;
  /** Set for the credential of a provider that names a private address only by its exact origin. */
  publicAddressOnly?: boolean;
}

/**
 * Build a `SecurityContext` directly from our AuthBinding + a resolved
 * credential. This populates the same fields that `mcp-from-openapi`'s
 * `SecurityResolver` expects so `resolveToolSecurity` (or our equivalent
 * direct invocation below) can produce headers/query/cookies the way
 * `buildRequest` consumes them.
 */
async function buildSecurityContext(args: {
  binding: AuthBinding;
  bundleId: string;
  resolver: CredentialResolver;
  /** The service the request goes to; a passed-through caller token must have been issued for it. */
  serviceBaseUrl: string;
  authInfo: CallerAuthInfo;
}): Promise<ResolvedAuth> {
  const { binding, bundleId, resolver, serviceBaseUrl, authInfo } = args;
  let publicAddressOnly: boolean | undefined;
  const onWildcardOrigin = () => void (publicAddressOnly = true);
  const resolveOptions = { bundleId, authInfo, serviceBaseUrl, onWildcardOrigin };
  switch (binding.kind) {
    case 'none':
      return { context: {} };
    case 'bearer': {
      if (binding.passthroughCallerToken) {
        const callerToken = callerTokenOf(authInfo);
        if (!callerToken) throw new PublicMcpError('passthrough caller token requested but the caller presented none');
        // Refused here when the token does not cover the service at all; `executeOperation` checks the
        // URL the request is built for as well, which a path parameter can move.
        const refusal = callerTokenRefusal(callerToken, serviceBaseUrl);
        if (refusal) throw new PublicMcpError(`passthrough caller token refused: ${refusal}`);
        return { context: { jwt: callerToken }, forwardedCallerToken: callerToken };
      }
      const token = await resolver.resolve(binding.vaultRef, resolveOptions);
      if (!token) throw new PublicMcpError(`bearer vaultRef "${binding.vaultRef}" did not resolve`);
      return { context: { jwt: token }, publicAddressOnly };
    }
    case 'apiKey': {
      const value = await resolver.resolve(binding.vaultRef, resolveOptions);
      if (!value) throw new PublicMcpError(`apiKey vaultRef "${binding.vaultRef}" did not resolve`);
      // Use named apiKeys so the SecurityResolver routes it to the declared
      // header / query slot named in the bundle (the mapper carries the slot).
      // Also set the legacy single-apiKey field for resolvers that look at it.
      return { context: { apiKeys: { [binding.name]: value }, apiKey: value }, publicAddressOnly };
    }
    case 'oauth2': {
      const token = await resolver.resolve(binding.vaultRef, resolveOptions);
      if (!token) throw new PublicMcpError(`oauth2 vaultRef "${binding.vaultRef}" did not resolve`);
      return { context: { oauth2Token: token }, publicAddressOnly };
    }
  }
}

/**
 * Project an OperationDescriptor + its service/auth context into the
 * McpOpenAPITool shape that the adapter's `buildRequest` consumes.
 */
function toMcpOpenAPITool(entry: HiddenOpEntry): McpOpenAPITool {
  const { op, service, authBinding } = entry;
  // The schema of a bundle refuses such an entry too
  const reserved = (op.mapper as ParameterMapper[]).find(
    ({ type, key, security }) => type === 'header' && !security && isReservedHeader(key),
  );
  if (reserved) throw new Error(`the header "${reserved.key}" takes no argument`);
  // Mapper for the security parameter, if any. The shape mirrors what
  // mcp-from-openapi's parser would produce so the SecurityResolver routes
  // the credential to the right slot.
  const securityMapper: ParameterMapper[] = [];
  if (authBinding.kind === 'apiKey') {
    securityMapper.push({
      inputKey: `__sec_${authBinding.name}`,
      type: authBinding.in,
      key: authBinding.name,
      required: false,
      security: { scheme: authBinding.name, type: 'apiKey', name: authBinding.name, in: authBinding.in },
    } as unknown as ParameterMapper);
  } else if (authBinding.kind === 'bearer') {
    securityMapper.push({
      inputKey: '__sec_bearer',
      type: 'header',
      key: 'Authorization',
      required: false,
      security: { scheme: 'bearer', type: 'http', httpScheme: 'bearer' },
    } as unknown as ParameterMapper);
  } else if (authBinding.kind === 'oauth2') {
    securityMapper.push({
      inputKey: '__sec_oauth2',
      type: 'header',
      key: 'Authorization',
      required: false,
      security: { scheme: 'oauth2', type: 'oauth2' },
    } as unknown as ParameterMapper);
  }

  return {
    name: op.operationId,
    description: op.description ?? op.summary ?? `${op.httpMethod} ${op.pathTemplate}`,
    inputSchema: op.inputSchema as never,
    outputSchema: op.outputSchema as never,
    mapper: [...op.mapper, ...securityMapper],
    metadata: {
      path: op.pathTemplate,
      method: op.httpMethod as HTTPMethod,
      operationId: op.operationId,
      operationSummary: op.summary,
      operationDescription: op.description,
      servers: [{ url: service.baseUrl }],
    } as never,
  };
}

/**
 * Resolve the security context to `{headers, query, cookies}` using the
 * `mcp-from-openapi` SecurityResolver. The resolver consumes the tool's
 * mapper array (not the tool object) plus a populated SecurityContext.
 */
type AwaitedSecurity = Awaited<ReturnType<McpSecurityResolver['resolve']>>;
async function resolveSecurity(tool: McpOpenAPITool, ctx: SecurityContext): Promise<AwaitedSecurity> {
  // Lazy import: SecurityResolver lives in mcp-from-openapi which is the
  // upstream the adapter wraps. A dynamic `import()` (not `require()`) keeps the
  // surface narrow AND stays bundlable on V8-isolate runtimes — esbuild inlines
  // a literal dynamic import, whereas a `require()` under an ESM `createRequire`
  // banner is left as a runtime resolve that fails on a Worker (no node_modules).
  const { SecurityResolver } = (await import('mcp-from-openapi')) as {
    SecurityResolver: new () => McpSecurityResolver;
  };
  const resolver = new SecurityResolver();
  return resolver.resolve(tool.mapper, ctx);
}

export interface OpenApiRuntimeDeps {
  outbound: OutboundOptions;
  resolver: CredentialResolver;
  allowedHosts: ReadonlySet<string>;
  logger: FrontMcpLogger;
  fetchImpl?: typeof fetch;
}

interface ExecuteOperationArgs {
  entry: HiddenOpEntry;
  bundleId: string;
  input: OperationInput;
  /** The caller the request is made for (anonymous when omitted): the resolver picks its credential, and a passthrough binding sends its token. */
  authInfo?: CallerAuthInfo;
  /** Aborts the request in flight, and keeps one from starting, once the call it belongs to has ended. */
  signal?: AbortSignal;
  /** Told the credentials of the request before anything uses them. The result of a failed call can repeat them. */
  onCredentials?: (credentials: SecurityContext) => void;
  deps: OpenApiRuntimeDeps;
}

/**
 * Execute one hidden operation against the customer's REST API. Returns a
 * structured envelope; never raw-stringifies the response into model context.
 * Throws `ToolCredentialsRequiredError` when the caller hasn't connected the
 * credential the operation's binding sends, so the caller is asked to connect it.
 */
export async function executeOperation(args: ExecuteOperationArgs): Promise<ExecutionResult> {
  const { entry, bundleId, authInfo = {}, deps } = args;

  let mcpTool: McpOpenAPITool;
  try {
    mcpTool = toMcpOpenAPITool(entry);
  } catch (e) {
    return failure(0, `tool projection failed: ${(e as Error).message}`);
  }

  let auth: ResolvedAuth;
  try {
    auth = await buildSecurityContext({
      binding: entry.authBinding,
      bundleId,
      resolver: deps.resolver,
      serviceBaseUrl: entry.service.baseUrl,
      authInfo,
    });
  } catch (e) {
    if (e instanceof ToolCredentialsRequiredError) throw e;
    const { isPublic, message } = toMcpError(e);
    return isPublic
      ? failure(0, `auth resolution failed: ${message}`)
      : internalFailure('auth resolution failed', message);
  }

  args.onCredentials?.(auth.context);
  return sendOperation(args, mcpTool, auth);
}

/** Build the operation's request with the resolved credential, check where it goes, and send it. */
async function sendOperation(
  { entry, input, signal, deps }: ExecuteOperationArgs,
  mcpTool: McpOpenAPITool,
  auth: ResolvedAuth,
): Promise<ExecutionResult> {
  const { outbound, allowedHosts, logger } = deps;

  let security: AwaitedSecurity;
  try {
    security = await resolveSecurity(mcpTool, auth.context);
  } catch (e) {
    return failure(0, `security resolve failed: ${(e as Error).message}`);
  }

  let req;
  try {
    req = buildRequest(mcpTool, input, security, entry.service.baseUrl, {
      allowPathSlashes: outbound.allowPathSlashes,
    });
  } catch (e) {
    return failure(0, `request build failed: ${(e as Error).message}`);
  }

  // The caller's token was checked against the service's base URL; the request must stay inside the
  // API it was issued for too. Path parameters are substituted into the URL, and URL parsing resolves
  // the result (`/v1/{id}/me` with an `id` of `..` is `/me`), so check the URL fetch will request.
  if (auth.forwardedCallerToken) {
    const refusal = callerTokenRefusal(auth.forwardedCallerToken, req.url);
    if (refusal) return failure(0, `auth resolution failed: passthrough caller token refused: ${refusal}`);
  }

  const ssrf = await checkOutboundUrl(req.url, allowedHosts, outbound);
  if (!ssrf.ok) {
    return internalFailure('ssrf check rejected request', String(ssrf.reason));
  }
  if (auth.publicAddressOnly) {
    // A name that only the egress proxy resolves has no address to look at here
    const unresolved = outbound.egressProxy !== undefined && !ssrf.addresses?.length;
    if (unresolved || ssrf.addresses?.some(({ address }) => classifyIpAddress(address)?.range !== 'public')) {
      return internalFailure(
        'ssrf check rejected request',
        `"${new URL(req.url).hostname}" ${unresolved ? 'has no address known here' : 'is at a private address'}; ` +
          "name its exact origin in the provider's origins",
      );
    }
  }
  if (outbound.egressProxy && outbound.egressProxyConnectTo !== 'hostname' && !ssrf.addresses?.length) {
    const hostname = new URL(req.url).hostname.replace(/^\[|\]$/g, '');
    if (!classifyIpAddress(hostname)) {
      return internalFailure(
        'ssrf check rejected request',
        `no address of "${hostname}" was approved to ask the egress proxy for; ` +
          "set outbound.egressProxyConnectTo: 'hostname' to have the proxy resolve it",
      );
    }
  }

  // Text or bytes: the clients below send nothing else, and a form's boundary is then in its content type.
  let body: string | Uint8Array<ArrayBuffer> | undefined;
  try {
    body = await encodeBody(req);
  } catch (e) {
    return failure(0, `request body serialization failed: ${(e as Error).message}`);
  }

  let fetchImpl: typeof fetch | PinnedFetch;
  try {
    fetchImpl = deps.fetchImpl ?? (await outboundFetch(outbound, ssrf));
  } catch (e) {
    return internalFailure('egress proxy unavailable', (e as Error).message);
  }

  const timeoutMs = entry.op.timeoutMs ?? outbound.defaultTimeoutMs;
  const maxBytes = entry.op.maxResponseBytes ?? outbound.defaultMaxResponseBytes;

  // Bound concurrent in-flight requests to this single host (B6). The timeout
  // clock starts AFTER a slot is acquired so queue wait doesn't count against
  // the op timeout. `req.url` already passed the SSRF allowlist above.
  const host = ((): string => {
    try {
      return new URL(req.url).hostname.toLowerCase();
    } catch {
      return req.url;
    }
  })();

  return withHostConcurrency(host, outbound.maxConcurrencyPerHost, async () => {
    if (signal?.aborted) return abortedFailure(signal);
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
    timer.unref?.();
    const requestSignal = signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal;

    try {
      const response = await fetchImpl(req.url, {
        method: req.method,
        headers: req.headers,
        body,
        signal: requestSignal,
        // SECURITY: never auto-follow redirects. `fetch` defaults to
        // `redirect: 'follow'`, which re-sends the request — INCLUDING the
        // vault-injected `Authorization`/api-key headers — to the redirect
        // target, even cross-origin. An allowlisted-but-compromised (or
        // open-redirecting) upstream could thus exfiltrate the credential to an
        // attacker host, and the SSRF allowlist (validated only on the initial
        // URL) would never re-evaluate the hop. `manual` makes the 3xx visible
        // here so we can refuse it instead of following blindly.
        redirect: 'manual',
      });
      // A redirect from the upstream is not followed (credential-exfiltration +
      // SSRF-allowlist-bypass guard). REST operations should resolve in one hop;
      // surface the redirect as a failure rather than chasing it with creds.
      // Browser runtimes report it as a status-0 `opaqueredirect`.
      if (isRedirectResponse(response)) {
        await response.body?.cancel().catch(() => undefined);
        return failure(
          response.status,
          `upstream returned a redirect (${response.status}); not followed to protect injected credentials`,
        );
      }
      const contentType = response.headers.get('content-type') ?? undefined;
      // A bodyless answer (204, 205, HEAD) has no data to parse or check against the output schema.
      if (response.body === null) {
        return { ok: response.ok, status: response.status, contentType, data: null, responseBytes: 0 };
      }
      const reader = response.body?.getReader();
      let received = 0;
      const receivedBytes = new ReceivedBytes(maxBytes);
      if (reader) {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) {
            received += value.byteLength;
            if (received > maxBytes) {
              await reader.cancel();
              return failure(response.status, `response exceeded maxResponseBytes (${maxBytes})`);
            }
            receivedBytes.add(value);
          }
        }
      }
      // Re-create Response so parseResponse can do its own content-type handling.
      const synthetic = new Response(receivedBytes.take(), {
        status: response.status,
        headers: response.headers,
      });
      const parsed = await parseResponse(synthetic);
      void logger;
      return {
        ok: response.ok,
        status: response.status,
        contentType,
        data: parsed.data,
        responseBytes: received,
      };
    } catch (e) {
      if (signal?.aborted) return abortedFailure(signal);
      if (timeoutController.signal.aborted) return failure(0, `timeout after ${timeoutMs}ms`);
      return internalFailure('request to the service failed', fetchFailureMessage(e as Error, outbound));
    } finally {
      clearTimeout(timer);
    }
  });
}

/**
 * A failed fetch's message with its innermost cause, where undici puts a proxy's answer, and, when the egress proxy
 * is asked for approved addresses by default, the setting that asks it for the hostname instead. Causes are read by
 * shape: undici builds some in another realm.
 */
function fetchFailureMessage(error: Error, outbound: OutboundOptions): string {
  let innermost: { message?: unknown; cause?: unknown } = error;
  while (typeof innermost.cause === 'object' && innermost.cause !== null) {
    innermost = innermost.cause as typeof innermost;
  }
  const cause = innermost !== error && typeof innermost.message === 'string' ? `: ${innermost.message}` : '';
  const hint =
    outbound.egressProxy && outbound.egressProxyConnectTo === undefined
      ? " (the egress proxy is asked for the approved address; set outbound.egressProxyConnectTo: 'hostname' if it allows destinations by hostname)"
      : '';
  return `${error.message}${cause}${hint}`;
}

/**
 * The `fetch` a request goes out with: through the egress proxy when one is set, else to the
 * addresses the outbound check resolved and judged. A Worker resolves and connects on the platform.
 */
async function outboundFetch(outbound: OutboundOptions, ssrf: SsrfCheckResult): Promise<typeof fetch | PinnedFetch> {
  if (outbound.egressProxy) {
    const approvedAddresses = outbound.egressProxyConnectTo === 'hostname' ? undefined : ssrf.addresses;
    return proxiedFetch(outbound.egressProxy, approvedAddresses);
  }
  if (ssrf.addresses?.length && !isEdgeRuntime()) return pinnedFetch(ssrf.addresses);
  return fetch;
}

function failure(status: number, error: string): ExecutionResult {
  return { ok: false, status, data: null, error, responseBytes: 0 };
}

/** A failure whose reason is the server's own business: production tells the caller only `what` failed. */
function internalFailure(what: string, reason: string): ExecutionResult {
  return { ...failure(0, `${what}: ${reason}`), publicError: what };
}

function abortedFailure(signal: AbortSignal): ExecutionResult {
  const reason = signal.reason instanceof Error ? signal.reason.message : String(signal.reason);
  return failure(0, `request aborted: ${reason}`);
}
