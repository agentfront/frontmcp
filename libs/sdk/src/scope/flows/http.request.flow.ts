import {
  deriveAuthorizationId,
  OrchestratedAuthorization,
  type OrchestratedProviderState,
  type OrchestratedTokenStore,
  type TokenRefreshCallback,
} from '@frontmcp/auth';
import { ORCHESTRATED_AUTH_ACCESSOR, OrchestratedAuthAccessorAdapter } from '@frontmcp/auth/schemas';
import { GuardStorageUnavailableError, type GuardManager } from '@frontmcp/guard';
import { internalZ as z } from '@frontmcp/lazy-zod';
import { randomUUID } from '@frontmcp/utils';

import { sessionVerifyOutputSchema } from '../../auth/flows/session.verify.flow';
import {
  authInfoFromAuthorization,
  authorizeSessionTermination,
  buildPartitionContext,
  challengeHeaders,
  decideIntent,
  decisionSchema,
  enforceIpFilter,
  Flow,
  FlowBase,
  FlowControl,
  FlowHooksOf,
  GLOBAL_RATE_LIMIT_CHECKED,
  httpInputSchema,
  httpOutputSchema,
  httpRespond,
  intentSchema,
  isStaticMode,
  normalizeEntryPrefix,
  normalizeScopeBase,
  partitionsByIdentity,
  ServerRequestTokens,
  sessionIdPresentedBy,
  type Authorization,
  type FlowPlan,
  type FlowRunOptions,
  type ScopeEntry,
  type ServerRequest,
} from '../../common';
import { isSessionlessProtocol, toLegacyProtocolFlags } from '../../common/types/options/transport/schema';
import { countsUnauthenticatedByIp } from '../../common/utils/unauthenticated-throttle.utils';
import {
  InvalidTransportSessionError,
  SessionEndUnconfirmedError,
  SessionOwnerUnreachableError,
  SessionVerificationFailedError,
} from '../../errors';
import { canOpenSessions } from '../../front-mcp/session-secret.check';
import { applyMachineIdHeader } from '../../ha/ha-headers';
import { isLandingPageRequest, landingPageOptionsOf } from '../../landing-page/landing-page.request';
import { detectSkillsOnlyMode, SKILLS_ONLY_REQUEST } from '../../skill/skill-mode.utils';
import { isProtocol20260728Request } from '../../transport/mcp-20260728';
import { type PersistentSessionOwnerStore } from '../../transport/persistent-session-owner';
import { type Scope } from '../scope.instance';
import { errorTextForLog, idForLog, stackForLog, textForLog } from './log-text';
import { headersForLog } from './request-log.redaction';

/** Whether a `Content-Type` header names `application/json`, with or without parameters such as `charset`. */
export function isJsonContentType(contentType: unknown): boolean {
  if (typeof contentType !== 'string') return false;
  return contentType.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}

const plan = {
  pre: [
    // request tracing
    'traceRequest',
    // throttle.ipFilter, before any other guard work and before authentication
    'checkIpFilter',
    // an MCP POST carries its message as application/json on every revision
    'checkContentType',
    // distributed deployments: serve a session's request on the node that owns it
    'relayToSessionOwner',
    // rate limiting / concurrency
    'acquireQuota',
    'acquireSemaphore',
    // `http.landingPage`: a browser opening the MCP URL gets a page, before auth
    'serveLandingPage',
    // route request to the correct flow
    'checkAuthorization',
    // rate limits keyed on the caller's verified identity
    'acquireIdentityQuota',
    // `?mode=skills_only`: the tool flows hide and refuse tools for this request
    'resolveSkillsOnlyMode',
    'router',
  ],
  execute: [
    // A Durable Object's persistent session serves only the caller that opened
    // it: anyone else presenting its id is answered as an unknown session. First,
    // before every protocol handler (2026-07-28 included), so none can serve it.
    'checkPersistentSessionOwner',
    // Protocol 2026-07-28. Runs before EVERY session-era handler — including
    // `handleWebFetch`, which answers any request carrying a Web `Request`
    // regardless of intent and would otherwise swallow 2026 traffic on a
    // Cloudflare Worker. Its output (`json` / `text` / `sse`) renders on both
    // the Node writer and the Web response renderer.
    'handleMcp2026',
    // Web-fetch (V8-isolate / Cloudflare Worker) MCP handling for every OTHER
    // revision. In web mode it responds with a Web `Response`, short-circuiting
    // the Node handle stages below; on the Node/Express path it's a no-op.
    'handleWebFetch',
    'handleLegacySse',
    'handleSse',
    'handleStreamableHttp',
    'handleStatefulHttp',
    'handleStatelessHttp',
    'applyDeleteNodeHeaders',
    'handleDeleteSession',
  ],
  finalize: [
    // audit/metrics
    'audit',
    'metrics',

    // cleanup
    'releaseSemaphore',
    'releaseQuota',
    'finalize',
  ],
  error: [],
} as const satisfies FlowPlan<string>;

export const httpRequestStateSchema = z.object({
  decision: decisionSchema,
  intent: intentSchema,
  verifyResult: sessionVerifyOutputSchema,
});

let missingSessionStatusNoted = false;

/** Say once per process that a request without a session id was answered 200, and how to answer 400. */
function noteMissingSessionStatus(logger: { warn(message: string): void }): void {
  if (missingSessionStatusNoted) return;
  missingSessionStatusNoted = true;
  logger.warn(
    'A JSON-RPC request without a session id was answered with HTTP 200 and the JSON-RPC error -32600. ' +
      'Set transport.sessions.missingSessionStatus to 400 to answer 400, as the MCP spec recommends; ' +
      '2.0 makes 400 the default.',
  );
}

const name = 'http:request' as const;
const { Stage } = FlowHooksOf('http:request');

declare global {
  interface ExtendFlows {
    'http:request': FlowRunOptions<
      HttpRequestFlow,
      typeof plan,
      typeof httpInputSchema,
      typeof httpOutputSchema,
      typeof httpRequestStateSchema
    >;
  }
}

@Flow({
  name,
  plan,
  access: 'public',
  inputSchema: httpInputSchema,
  outputSchema: httpOutputSchema,
  middleware: {
    path: '/',
  },
})
export default class HttpRequestFlow extends FlowBase<typeof name> {
  /** An MCP 2026-07-28 request answered with an SSE stream closes once the stream ends (`future.finalizeAfterStream`). */
  static override readonly closesAfterStreamedAnswer = true;

  logger = this.scope.logger.child('HttpRequestFlow');
  private requestStartTime = 0;
  private requestId = '';

  static canActivate(request: ServerRequest, scope: ScopeEntry) {
    const requestPath = normalizeEntryPrefix(request.path);
    const prefix = normalizeEntryPrefix(scope.entryPath);
    const scopePath = normalizeScopeBase(scope.routeBase);
    const basePath = `${prefix}${scopePath}`;

    return (
      requestPath === basePath || // Modern transports: /
      requestPath === `${basePath}/sse` || // Legacy SSE: /sse
      requestPath === `${basePath}/message` // Legacy SSE: /message
    );
  }

  @Stage('traceRequest')
  async traceRequest() {
    const { request } = this.rawInput;
    this.requestStartTime = Date.now();

    // Get FrontMcpContext from AsyncLocalStorage (already initialized by FlowInstance.runWithContext)
    const ctx = this.tryGetContext();
    // Use randomUUID() for fallback instead of Math.random() to avoid collisions under load
    this.requestId = ctx?.requestId ?? `req-${randomUUID()}`;

    // Extract request details for logging
    const headers = request.headers ?? {};
    const body = request.body as Record<string, unknown> | undefined;
    const userAgent = headers['user-agent'] as string | undefined;
    const contentType = headers['content-type'] as string | undefined;
    const accept = headers['accept'] as string | undefined;
    // Use sessionId from context (which generates unique anon IDs) or header
    // 'no-session' is a logging fallback only, not used for SESSION providers
    const sessionId = ctx?.sessionId ?? (headers['mcp-session-id'] as string) ?? 'no-session';

    this.logger.info(`[${this.requestId}] ▶ ${request.method} ${request.path}`, {
      requestId: this.requestId,
      traceId: ctx?.traceContext.traceId?.slice(0, 16),
      method: request.method,
      path: request.path,
      userAgent: userAgent?.slice(0, 50),
      sessionId: sessionId?.slice(0, 20),
      contentType: textForLog(contentType),
      accept: textForLog(accept),
      hasBody: !!request.body,
      bodyMethod: textForLog(body?.['method']),
    });

    // Log sanitized headers for debugging connection issues: credentials redacted, session ids truncated
    this.logger.debug(`[${this.requestId}] HEADERS`, { headers: this.loggableHeaders(headers) });
  }

  /** The request headers as the debug log shows them; the static-auth credential header is redacted whatever its name. */
  private loggableHeaders(headers: Record<string, unknown>): Record<string, unknown> {
    const authOptions = this.scope.auth?.options;
    const credentialHeader = authOptions && isStaticMode(authOptions) ? authOptions.header.toLowerCase() : undefined;
    return Object.fromEntries(
      Object.entries(headersForLog(headers)).map(([headerName, value]) => [
        headerName,
        headerName.toLowerCase() === credentialHeader ? '[REDACTED]' : value,
      ]),
    );
  }

  @Stage('checkIpFilter')
  async checkIpFilter() {
    enforceIpFilter(this.scope, this.tryGetContext()?.metadata.clientIp, () =>
      httpRespond.json(
        {
          jsonrpc: '2.0',
          id: this.jsonRpcRequestId(),
          error: { code: -32001, message: 'Forbidden: client IP rejected by ipFilter' },
        },
        { status: 403 },
      ),
    );
  }

  @Stage('checkContentType')
  async checkContentType() {
    const { request } = this.rawInput;
    if (request.method.toUpperCase() !== 'POST' || isJsonContentType(request.headers?.['content-type'])) return;
    this.logger.warn(`[${this.requestId}] refused a POST whose Content-Type is not application/json`);
    this.respond(
      httpRespond.json(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32000, message: 'Unsupported Media Type: Content-Type must be application/json' },
        },
        { status: 415 },
      ),
    );
  }

  /**
   * Distributed deployments: a request for an MCP session that another live node owns
   * is relayed to that node, which runs it through its own `http:request` flow (auth,
   * quota, routing, transport, hooks) and streams the response back through this one.
   * Runs before quota and authentication so the owner does that work once.
   *
   * A session whose owner stopped is served here instead: the transport stages take it
   * over from the session store. When the owner is alive but does not answer, the client
   * gets a retryable 503 rather than a session it cannot use.
   */
  @Stage('relayToSessionOwner')
  async relayToSessionOwner() {
    const transportService = this.scope.transportService;
    if (!transportService) return;
    const { request, response } = this.rawInput;

    const owner = await transportService.findRemoteSessionOwner(request);
    if (!owner) return;

    this.logger.verbose(`[${this.requestId}] relaying to session owner ${owner.nodeId}`);
    try {
      await transportService.relayToSessionOwner(owner, request, response);
    } catch (error) {
      if (!(error instanceof SessionOwnerUnreachableError)) throw error;
      this.logger.warn(`[${this.requestId}] session owner unreachable: ${error.reason}`, { owner: owner.nodeId });
      this.respond(
        httpRespond.json(
          { jsonrpc: '2.0', id: this.jsonRpcRequestId(), error: { code: -32000, message: error.getPublicMessage() } },
          { status: error.statusCode, headers: { 'Retry-After': String(error.retryAfterSeconds) } },
        ),
      );
      return;
    }
    this.handled();
  }

  @Stage('acquireQuota')
  async acquireQuota() {
    const manager = this.scope.rateLimitManager;
    const globalConfig = manager?.config?.global;
    if (!manager || !globalConfig || partitionsByIdentity(globalConfig.partitionBy)) return;
    await this.enforceGlobalRateLimit(manager);
  }

  @Stage('acquireIdentityQuota')
  async acquireIdentityQuota() {
    const manager = this.scope.rateLimitManager;
    const globalConfig = manager?.config?.global;
    if (!manager || !globalConfig || !partitionsByIdentity(globalConfig.partitionBy)) return;
    await this.enforceGlobalRateLimit(manager);
  }

  private async enforceGlobalRateLimit(manager: GuardManager): Promise<void> {
    const context = this.tryGetContext();
    let result: Awaited<ReturnType<GuardManager['checkGlobalRateLimit']>>;
    try {
      const partition = buildPartitionContext(context);
      // `unauthenticated: 'ip'`: a request without a verified caller (one answered 401 too) counts under its IP
      const unverified =
        countsUnauthenticatedByIp(manager.config.global) &&
        (this.state.verifyResult?.kind !== 'authorized' || partition?.userId === undefined);
      result = unverified
        ? await manager.checkUnauthenticatedRateLimit(partition?.clientIp)
        : await manager.checkGlobalRateLimit(partition);
    } catch (error) {
      // The limit store went away while the server runs. Rate limits fail closed, but the
      // refusal is the public 503 the guard documents, not an unhandled flow error (a bare 500).
      if (!(error instanceof GuardStorageUnavailableError)) throw error;
      this.logger.warn(`[${this.requestId}] acquireQuota: ${error.message}`);
      this.respond(
        httpRespond.json(
          {
            jsonrpc: '2.0',
            id: this.jsonRpcRequestId(),
            error: {
              code: -32603,
              message: 'Service temporarily unavailable: the rate-limit store cannot be reached',
              data: { code: error.code },
            },
          },
          { status: error.statusCode, headers: { 'Retry-After': '1' } },
        ),
      );
      return;
    }
    context?.set(GLOBAL_RATE_LIMIT_CHECKED, true);
    if (result.allowed) return;

    const retryAfter = Math.ceil((result.retryAfterMs ?? 60_000) / 1000);
    this.respond(
      httpRespond.json(
        {
          jsonrpc: '2.0',
          id: this.jsonRpcRequestId(),
          error: { code: -32029, message: `Rate limit exceeded. Retry after ${retryAfter} seconds` },
        },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } },
      ),
    );
  }

  private jsonRpcRequestId(): string | number | null {
    const requestBody = this.rawInput.request.body as { id?: string | number | null } | undefined;
    return requestBody?.id ?? null;
  }

  @Stage('serveLandingPage')
  async serveLandingPage() {
    const { request } = this.rawInput;
    const accept = request.headers?.['accept'];
    if (!isLandingPageRequest(this.scope, { method: request.method, path: request.path, accept })) return;
    const { landingPageOutput } = await import('../../landing-page/landing-page.js');
    this.respond(await landingPageOutput(this.scope, request, landingPageOptionsOf(this.scope) ?? {}));
  }

  @Stage('checkAuthorization')
  async checkAuthorization() {
    const { request } = this.rawInput;
    this.logger.verbose(`[${this.requestId}] checkAuthorization: verifying session`);

    try {
      // An anonymous or static-key caller of a request without a session gets none minted (#629).
      const result = await this.scope.runFlow('session:verify', {
        request,
        sessionless: this.servesProtocol20260728() || (!canOpenSessions() && this.keepsNoSessions()),
      });
      if (!result) {
        this.logger.error(`[${this.requestId}] failed to verify session`);
        throw new SessionVerificationFailedError();
      }
      this.state.set({
        verifyResult: result,
      });

      // Update FrontMcpContext with verified auth info if available
      // This allows all subsequent stages to access the auth info via context
      if (result.kind === 'authorized' && result.authorization) {
        const ctx = this.tryGetContext();
        if (ctx) {
          const { token, user } = result.authorization;
          // Only a session the request presented is its verified session. MCP 2026-07-28 has no
          // sessions, so an `mcp-session-id` sent with such a request is not one either.
          const presentedSessionId = this.servesProtocol20260728() ? undefined : sessionIdPresentedBy(request);
          ctx.recordAuthorization(authInfoFromAuthorization(result.authorization, presentedSessionId));

          // Bind `this.orchestration` for tools in orchestrated (local/remote)
          // mode so `this.orchestration.getToken(id)` resolves a live upstream
          // token instead of throwing the Null-accessor error.
          await this.bindOrchestrationAccessor(ctx, token, user);
        }
      }
    } catch (error) {
      // FlowControl is expected control flow, not an error
      if (!(error instanceof FlowControl)) {
        this.logError(error, 'checkAuthorization');
      }
      throw error;
    }
  }

  /**
   * Build a live {@link OrchestratedAuthAccessorAdapter} for the verified request
   * and register it under {@link ORCHESTRATED_AUTH_ACCESSOR} so tools can read
   * upstream provider tokens via `this.orchestration.getToken(id)`.
   *
   * `session:verify` returns a lightweight authorization (`{ token, user, … }`)
   * rather than a full OrchestratedAuthorization, so we reconstruct one here from
   * the verified JWT + the primary auth's encrypted token store (the same store
   * the federated provider-callback flow wrote upstream tokens into, keyed by
   * `deriveAuthorizationId(token)`). No-op unless the scope is in orchestrated
   * mode with a token store and a non-empty bearer token — so public/transparent
   * and anonymous requests are unaffected.
   *
   * Security: tokens stay server-side and AES-GCM-encrypted at rest; only the
   * non-PII provider ids are read here to project the authorization.
   */
  private async bindOrchestrationAccessor(
    ctx: { setContextToken: (token: unknown, instance: unknown) => void },
    token: string,
    user: { sub?: string; name?: string; email?: string; picture?: string; exp?: number },
  ): Promise<void> {
    const auth = this.scope.auth as
      | {
          orchestratedTokenStore?: OrchestratedTokenStore;
          options?: { mode?: string };
          providerTokenRefresher?: () => TokenRefreshCallback | undefined;
          remoteProviderId?: string;
        }
      | undefined;
    // Only local/remote (orchestrated) modes carry an upstream token store.
    const mode = auth?.options?.mode;
    const isOrchestrated = mode === 'local' || mode === 'remote';
    if (!token || !auth?.orchestratedTokenStore || !isOrchestrated) {
      return;
    }

    const tokenStore = auth.orchestratedTokenStore;

    // Load the providers the user linked (written by the federated flow under
    // the same authorization id). Failure to read must not break the request.
    let providers: Record<string, OrchestratedProviderState> | undefined;
    try {
      const authorizationId = deriveAuthorizationId(token);
      const providerIds = await tokenStore.getProviderIds(authorizationId);
      providers = Object.fromEntries(providerIds.map((id) => [id, { id }]));
    } catch (err) {
      this.logger.warn(`[${this.requestId}] failed to load orchestrated providers: ${String(err)}`);
    }

    const authorization = OrchestratedAuthorization.create({
      token,
      user: { sub: user.sub ?? 'unknown', name: user.name, email: user.email, picture: user.picture },
      expiresAt: user.exp ? user.exp * 1000 : undefined,
      tokenStore,
      // An expired provider token is renewed with its refresh token (`refresh`).
      onTokenRefresh: auth.providerTokenRefresher?.(),
      providers,
      // Remote mode has one provider, so `getToken()` without an id means it.
      ...(mode === 'remote' && auth.remoteProviderId ? { primaryProviderId: auth.remoteProviderId } : {}),
    });

    ctx.setContextToken(ORCHESTRATED_AUTH_ACCESSOR, new OrchestratedAuthAccessorAdapter(authorization));
  }

  /**
   * Whether this request is served under MCP protocol 2026-07-28.
   *
   * A V8-isolate deployment (Cloudflare Worker) defaults to the stateless revision: it needs no
   * session storage, so an unversioned call is served directly instead of minting a session in a
   * Durable Object. Node keeps defaulting to the session pipeline. Either way an explicit declaration
   * from the client always wins.
   */
  private servesProtocol20260728(): boolean {
    const { request } = this.rawInput;
    const isWebMode = !!(request as unknown as Record<PropertyKey, unknown>)[ServerRequestTokens.webRequest];
    const defaultProtocolVersion =
      this.scope.metadata.transport?.defaultProtocolVersion ?? (isWebMode ? '2026-07-28' : 'legacy');
    return isProtocol20260728Request({
      headers: request.headers,
      body: request.body,
      defaultVersion: defaultProtocolVersion,
    });
  }

  /** Whether no client of this request's server gets a session: a fetch handler's without a session's host, or on `'stateless-api'`. */
  private keepsNoSessions(): boolean {
    const request = this.rawInput.request as unknown as Record<PropertyKey, unknown>;
    if (request[ServerRequestTokens.webRequest]) return !request[ServerRequestTokens.webTransport];
    return isSessionlessProtocol(this.scope.metadata.transport?.protocol);
  }

  @Stage('resolveSkillsOnlyMode')
  async resolveSkillsOnlyMode() {
    if (detectSkillsOnlyMode(this.rawInput.request.query)) this.tryGetContext()?.set(SKILLS_ONLY_REQUEST, true);
  }

  @Stage('router')
  async router() {
    try {
      const { request } = this.rawInput;
      this.logger.verbose(`[${this.requestId}] router: check request decision`);

      // Use transport config from scope metadata (top-level transport config only)
      const transportConfig = this.scope.metadata.transport;
      if (!transportConfig) {
        this.logger.error(`[${this.requestId}] transport config not found in scope metadata`);
        this.respond(
          httpRespond.json(
            { error: 'Internal Server Error', message: 'Transport configuration missing' },
            { status: 500 },
          ),
        );
        return;
      }
      // Convert protocol preset to legacy boolean flags for decideIntent
      const legacyFlags = toLegacyProtocolFlags(transportConfig.protocol);
      this.logger.debug(`[${this.requestId}] transport config`, {
        protocol: transportConfig.protocol,
        enableLegacySSE: legacyFlags.enableLegacySSE,
        enableStreamableHttp: legacyFlags.enableStreamableHttp,
        path: request.path,
        accept: textForLog(request.headers?.['accept']),
      });
      const decision = decideIntent(request, { ...legacyFlags, tolerateMissingAccept: true });

      // Web mode (V8-isolate / worker): every request is handled independently by
      // the WebStandard transport — there is no session handshake. If intent
      // decoding came back 'unknown' only because no session was presented (the
      // common case under the session-oriented `legacy`/`modern` presets), treat
      // it as stateless so it still routes to `handleWebFetch`. Auth is unaffected
      // — the authorized/unauthorized/forbidden branches below still run, so a
      // missing/invalid token on a real MCP request still yields 401/403.
      const isWebMode = !!(request as unknown as Record<PropertyKey, unknown>)[ServerRequestTokens.webRequest];
      if (isWebMode && decision.intent === 'unknown') {
        decision.intent = 'stateless-http';
      }

      this.logger.debug(`[${this.requestId}] decision result`, {
        intent: decision.intent,
        reasons: decision.reasons,
        debug: decision.debug,
      });

      // ── MCP protocol 2026-07-28 ────────────────────────────────────────────
      // This revision is stateless: no `initialize`, no `Mcp-Session-Id`, and
      // version negotiation happens per-request. None of the session-oriented
      // branches below apply to it, and several would actively misroute it
      // (a sessionless POST becomes "send initialize first", a DELETE becomes
      // session termination), so the claim is made here — before any of them.
      //
      // Detection is explicit: only a request that declares 2026-07-28 (or uses
      // a method introduced by it) is claimed, which is what leaves every
      // earlier revision on its original path (see `servesProtocol20260728`).
      if (this.servesProtocol20260728()) {
        const verify = this.state.required.verifyResult;
        if (verify.kind === 'authorized') {
          request[ServerRequestTokens.auth] = verify.authorization;
        } else if (verify.kind === 'forbidden') {
          this.logger.warn(`[${this.requestId}] mcp-20260728: forbidden, insufficient scope`);
          this.respond(httpRespond.forbidden({ headers: challengeHeaders(verify.prmMetadataHeader) }));
          return;
        } else {
          this.logger.warn(`[${this.requestId}] mcp-20260728: unauthorized`);
          this.respond(httpRespond.unauthorized({ headers: challengeHeaders(verify.prmMetadataHeader) }));
          return;
        }

        this.logger.verbose(`[${this.requestId}] routing to mcp-20260728 pipeline`);
        this.state.set('intent', 'mcp-20260728');
        return;
      }

      // #380 — Detect JSON-RPC POST/GET requests without a session/initialize
      // and surface a structured JSON-RPC error envelope instead of letting
      // them fall through to Express's default 404 (which returns HTML and
      // breaks every MCP client SDK that parses the response as JSON).
      // The body shape check (`jsonrpc + method`) is sufficient — only
      // genuine JSON-RPC requests get the error envelope; everything else
      // (favicon, health probes, custom routes) still falls through.
      const routerBody = request.body as Record<string, unknown> | undefined;
      const isJsonRpcRequest =
        request.method.toUpperCase() !== 'DELETE' &&
        routerBody &&
        typeof routerBody === 'object' &&
        routerBody['jsonrpc'] === '2.0' &&
        typeof routerBody['method'] === 'string' &&
        routerBody['method'] !== 'initialize';
      const respondNoSession = (): never => {
        const requestId = (routerBody?.['id'] as string | number | null | undefined) ?? null;
        const status = this.scope.metadata.transport?.sessions?.missingSessionStatus ?? 200;
        if (status === 200) noteMissingSessionStatus(this.logger);
        // `this.respond(...)` always throws a FlowControl envelope; we cast the
        // call to `never` rather than emitting an unreachable Error so the
        // dependency on FlowControl semantics is explicit.
        return this.respond({
          kind: 'json',
          status,
          contentType: 'application/json; charset=utf-8',
          body: {
            jsonrpc: '2.0',
            id: requestId,
            error: {
              code: -32600,
              message: 'Session not initialized — send `initialize` first',
              data: { transport: 'streamable-http', expected: 'initialize' },
            },
          },
        }) as never;
      };

      // Handle DELETE method immediately - it's for session termination
      // regardless of what protocol the session was created with
      if (request.method.toUpperCase() === 'DELETE') {
        this.logger.verbose(`[${this.requestId}] DELETE request, using decision intent: ${decision.intent}`);
        if (decision.intent === 'unknown') {
          // DELETE without session ID - forward to next middleware
          // to allow custom DELETE handlers by developers
          this.logger.verbose(`[${this.requestId}] DELETE with unknown intent, forwarding to next middleware`);
          this.next();
          return;
        }

        // SECURITY: session termination MUST be authenticated and scoped to the
        // caller's OWN session. Previously the DELETE branch returned here
        // before the authorization result was ever consulted, so an
        // unauthenticated attacker who knew a session id could terminate ANY
        // session (cross-session DoS). Delegate the decision to the pure,
        // unit-tested `authorizeSessionTermination`.
        const deleteVerify = this.state.required.verifyResult;
        const requestedSessionId =
          (request[ServerRequestTokens.sessionId] as string | undefined) ??
          (request.headers['mcp-session-id'] as string | undefined) ??
          (request.query?.['sessionId'] as string | undefined);
        const deleteAuthz = authorizeSessionTermination(deleteVerify, requestedSessionId);
        // A Durable Object's persistent session has an id `session:verify` cannot check, so
        // `authorizeSessionTermination` never finds it owned. Who may end it is decided by who
        // opened it, in `checkPersistentSessionOwner`; the request only has to be authenticated.
        if (request[ServerRequestTokens.webTransport] && deleteAuthz.kind !== 'unauthorized') {
          request[ServerRequestTokens.auth] = (deleteVerify as { authorization: unknown }).authorization;
          this.state.set('intent', decision.intent);
          return;
        }
        if (deleteAuthz.kind === 'unauthorized') {
          this.logger.warn(`[${this.requestId}] DELETE session denied: request is not authenticated`);
          this.respond(
            httpRespond.unauthorized({
              headers: challengeHeaders((deleteVerify as { prmMetadataHeader?: string }).prmMetadataHeader ?? 'Bearer'),
            }),
          );
          return;
        }
        if (deleteAuthz.kind === 'forbidden') {
          this.logger.warn(`[${this.requestId}] DELETE session denied: caller does not own the requested session id`);
          // Never terminate (or confirm the existence of) another caller's session.
          this.respond(httpRespond.notFound('Session not found'));
          return;
        }
        if (this.scope.notifications.isSessionEnded(deleteAuthz.sessionId)) {
          // A DELETE already ended this session: there is none left to end, so this one is answered as an
          // unknown id is. A DELETE that answered a retryable error is not counted, so its retry proceeds.
          this.logger.warn(`[${this.requestId}] DELETE session denied: the session was already ended`);
          // A skill state save still in flight when the session ended can write it back, so it is cleared again
          await this.scope.skillSession?.endSession(deleteAuthz.sessionId).catch((error: unknown) => {
            this.logger.warn(`[${this.requestId}] Failed to forget the skill session again: ${String(error)}`);
          });
          this.respond(httpRespond.notFound('Session not found'));
          return;
        }
        // Bind the VERIFIED authorization + session id so handleDeleteSession
        // terminates the caller's own session and can clean up its transport.
        request[ServerRequestTokens.auth] = (deleteVerify as { authorization: unknown }).authorization;
        request[ServerRequestTokens.sessionId] = deleteAuthz.sessionId;
        this.state.set('intent', decision.intent);
        return;
      }

      const { verifyResult } = this.state.required;
      if (verifyResult.kind === 'authorized') {
        const { authorization } = verifyResult;
        request[ServerRequestTokens.auth] = authorization;

        // Update FrontMcpContext session metadata (auth info already set in checkAuthorization)
        if (authorization.session?.payload) {
          const ctx = this.tryGetContext();
          if (ctx) {
            ctx.updateSessionMetadata(authorization.session.payload);
          }
        }

        if (authorization.session) {
          const sessionId = authorization.session.id;
          request[ServerRequestTokens.sessionId] = sessionId;

          // Check if the session has been terminated (via DELETE).
          // Per MCP spec §Session Management:
          //   - Server MUST respond with 404 to requests containing a terminated session ID.
          //   - Client MUST start a new session by sending InitializeRequest without session ID.
          // EXCEPTION: initialize with a valid signed session ID re-initializes under the
          // same session ID. The session is unmarked from terminated so subsequent requests
          // (notifications/initialized, tools/list, etc.) work normally.
          if (this.scope.notifications.isSessionTerminated(sessionId)) {
            const body = request.body as { method?: string } | undefined;
            if (body?.method === 'initialize') {
              this.logger.info(
                `[${this.requestId}] Initialize with terminated session ${sessionId.slice(0, 20)}... - re-initializing`,
              );
              // Remove from terminated set — session is being re-initialized
              this.scope.notifications.unmarkTerminated(sessionId);
              // Signal to onInitialize that this is a re-initialization of a terminated session
              request[ServerRequestTokens.reinitialize] = true;
              // Keep session refs intact — parseInput will reuse the session ID
              // Fall through to decision-based routing (don't return 404)
            } else {
              this.logger.warn(`[${this.requestId}] Request to terminated session: ${sessionId.slice(0, 20)}...`);
              this.respond(httpRespond.notFound('Session not found'));
              return;
            }
          }

          // Safely access payload.protocol with null check
          const protocol = authorization.session?.payload?.protocol;
          if (protocol) {
            this.logger.verbose(`[${this.requestId}] decision from session: ${protocol}`);
            this.state.set('intent', protocol);
            return;
          }
        }

        if (decision.intent === 'unknown') {
          if (isJsonRpcRequest) {
            this.logger.info(
              `[${this.requestId}] no session, JSON-RPC body present — responding with structured error (#380)`,
            );
            respondNoSession();
          }
          // continue to other middleware
          // with authentication (public/authorized routes)
          this.logger.verbose(`[${this.requestId}] decision is unknown, continue to next http middleware`);
          this.next();
          return; // Explicit return for clarity (this.next() throws FlowControl)
        }

        // register decision intent to state
        // and move to next stage
        this.logger.verbose(`[${this.requestId}] decision is request info: ${decision.intent}`);
        this.state.set('intent', decision.intent);
      } else if (verifyResult.kind === 'forbidden') {
        if (decision.intent === 'unknown') {
          if (isJsonRpcRequest) {
            respondNoSession();
          }
          this.logger.verbose(
            `[${this.requestId}] forbidden with unknown intent, continue to other public http middleware`,
          );
          this.next();
          return;
        }
        // Token is valid but has insufficient scopes (RFC 6750 §3.1 → 403)
        this.logger.warn(`[${this.requestId}] forbidden: insufficient scope`);
        this.respond(
          httpRespond.forbidden({
            headers: challengeHeaders(verifyResult.prmMetadataHeader),
          }),
        );
      } else {
        this.logger.verbose(`[${this.requestId}] not authorized request, check decision intent: ${decision.intent}`);
        if (decision.intent === 'unknown') {
          if (isJsonRpcRequest) {
            respondNoSession();
          }
          this.logger.verbose(`[${this.requestId}] decision is unknown, continue to other public http middleware`);
          // continue to other middleware
          // without authentication (public routes)
          this.next();
          return; // Explicit return for clarity (this.next() throws FlowControl)
        }

        this.logger.warn(`[${this.requestId}] decision is ${decision.intent}, but not authorized, respond with 401`);
        // if the decision is specific mcp transport and no auth
        // then respond with 401
        this.respond(
          httpRespond.unauthorized({
            headers: challengeHeaders(verifyResult.prmMetadataHeader),
          }),
        );
      }
    } catch (error) {
      // FlowControl is expected control flow, not an error
      if (!(error instanceof FlowControl)) {
        this.logError(error, 'router');
      }
      throw error;
    }
  }

  /**
   * Web-fetch (V8-isolate) MCP execute stage. The worker carries its native Web
   * `Request` on the normalized `ServerRequest` under {@link
   * ServerRequestTokens.webRequest}; its presence is the web-mode signal. When
   * present, this stage runs the MCP request through the SDK's
   * `WebStandardStreamableHTTPServerTransport` (via {@link runWebStandardMcp})
   * and responds with the resulting Web `Response` — so the worker runs the SAME
   * `http:request` flow (auth, quota, router, audit, metrics + hooks all apply)
   * and only the transport rendering differs per runtime.
   *
   * On the Node/Express path there is no `webRequest`, so this is a no-op and the
   * request falls through to the Node-`ServerResponse`-coupled handle stages.
   * Auth has already been enforced by `router` (a 401/403 short-circuits before
   * execute), and the verified authorization is read from the request token.
   */
  /**
   * A Durable Object's persistent MCP session (the web-fetch request carries its
   * server + transport under {@link ServerRequestTokens.webTransport}) belongs to
   * the caller that opened it. Its `mcp-session-id` is a plain id the worker's
   * router chose, which `session:verify` cannot check against the caller's
   * token, so the first request to reach the session claims it for its caller
   * and any other caller is answered as MCP answers an unknown session (404),
   * before the transport sees the request. The caller is its verified subject
   * (and tenant, under `auth.tenant`), else its token; an anonymous caller
   * without a token has neither, and the unguessable id is then the only
   * credential, as for any anonymous session.
   * The owner is also recorded in the session's owner store (a Durable Object's
   * storage), so an instance rebuilt after eviction keeps refusing strangers.
   * No-op outside that path.
   */
  @Stage('checkPersistentSessionOwner')
  async checkPersistentSessionOwner() {
    const req = this.rawInput.request as unknown as Record<PropertyKey, unknown>;
    const persistent = req[ServerRequestTokens.webTransport];
    if (!req[ServerRequestTokens.webRequest] || !persistent || typeof persistent !== 'object') return;

    const { claimPersistentSession, persistentSessionCallerKey } = await import(
      '../../transport/persistent-session-owner.js'
    );
    const authorization = req[ServerRequestTokens.auth] as Authorization | undefined;
    const callerKey = persistentSessionCallerKey(authorization);
    // A Durable Object keeps the owner in its storage, so an instance rebuilt after eviction still
    // knows it (the decision stays here; the store only remembers it).
    const store = (persistent as { owner?: PersistentSessionOwnerStore }).owner;
    const claim = claimPersistentSession(persistent, callerKey, store);
    if (claim === 'claimed') {
      await store?.save(callerKey);
      return;
    }
    if (claim === 'owner') return;

    this.logger.warn(`[${this.requestId}] Persistent session refused: it was opened by another caller`);
    // What MCP answers for a session it doesn't know: the client starts a new one.
    this.respond(
      httpRespond.json(
        { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null },
        { status: 404 },
      ),
    );
  }

  @Stage('handleWebFetch')
  async handleWebFetch() {
    const { request } = this.rawInput;
    const req = request as unknown as Record<PropertyKey, unknown>;
    const webRequest = req[ServerRequestTokens.webRequest] as Request | undefined;
    if (!webRequest) return; // Node/Express path — defer to the Node handle stages.

    try {
      const webCtx = req[ServerRequestTokens.webCtx] as { waitUntil?(promise: Promise<unknown>): void } | undefined;

      const { runWebStandardMcp } = await import('../../transport/web-standard-mcp.js');
      const { buildScopedServerOptions } = await import('../../transport/build-scoped-server-options.js');
      const { expandProtocolConfig } = await import('../../common/types/options/transport/schema.js');

      // `FlowBase` types `this.scope` as the narrow `ScopeEntry`, but the concrete
      // runtime value is the full `Scope` the MCP wiring helpers need.
      const scope = this.scope as unknown as Scope;

      // SSE streaming on POST mirrors the transport protocol: stream when
      // Streamable HTTP is on and JSON-only buffering is off.
      const proto = expandProtocolConfig(scope.metadata.transport?.protocol);
      const sse = proto.streamable && !proto.json;

      // The verified authorization the `router` stage attached. Project it to the
      // MCP `AuthInfo` shape the handlers expect (same mapping as checkAuthorization).
      const authorization = req[ServerRequestTokens.auth] as Authorization | undefined;
      const authInfo = authorization
        ? authInfoFromAuthorization(authorization, sessionIdPresentedBy(request))
        : undefined;

      // Stateful sessions: a Durable Object threads its persistent server +
      // transport here so the GET notification stream stays open across requests.
      const persistent = req[ServerRequestTokens.webTransport] as
        | Parameters<typeof runWebStandardMcp>[2]['persistent']
        | undefined;

      const response = await runWebStandardMcp(scope, webRequest, {
        serverOptions: buildScopedServerOptions(scope),
        authInfo,
        sse,
        ctx: webCtx,
        persistent,
      });
      this.respond(httpRespond.webResponse(response));
    } catch (error) {
      // FlowControl is expected control flow, not an error
      if (!(error instanceof FlowControl)) {
        this.logError(error, 'handleWebFetch');
      }
      throw error;
    }
  }

  /**
   * MCP protocol 2026-07-28. Delegates to `handle:mcp-20260728`, which owns header
   * validation, `server/discover`, `subscriptions/listen`, MRTR, and result
   * decoration for that revision.
   */
  @Stage('handleMcp2026', {
    filter: ({
      state: {
        required: { intent },
      },
    }) => intent === 'mcp-20260728',
  })
  async handleMcp2026() {
    try {
      const response = await this.scope.runFlow('handle:mcp-202607280728', this.rawInput);
      if (response) {
        this.respond(response);
      }
      this.handled();
    } catch (error) {
      // FlowControl is expected control flow, not an error
      if (!(error instanceof FlowControl)) {
        this.logError(error, 'handleMcp2026');
      }
      throw error;
    }
  }

  @Stage('handleLegacySse', {
    filter: ({
      state: {
        required: { intent },
      },
    }) => intent === 'legacy-sse',
  })
  async handleLegacySse() {
    try {
      const response = await this.scope.runFlow('handle:legacy-sse', this.rawInput);
      if (response) {
        this.respond(response);
      }
      this.handled();
    } catch (error) {
      // FlowControl is expected control flow, not an error
      if (!(error instanceof FlowControl)) {
        this.logError(error, 'handleLegacySse');
      }
      throw error;
    }
  }

  @Stage('handleSse', {
    filter: ({
      state: {
        required: { intent },
      },
    }) => intent === 'sse',
  })
  async handleSse() {
    try {
      const response = await this.scope.runFlow('handle:streamable-http', this.rawInput);
      if (response) {
        this.respond(response);
      }
      this.next();
    } catch (error) {
      // FlowControl is expected control flow, not an error
      if (!(error instanceof FlowControl)) {
        this.logError(error, 'handleSse');
      }
      throw error;
    }
  }

  @Stage('handleStreamableHttp', {
    filter: ({
      state: {
        required: { intent },
      },
    }) => intent === 'streamable-http',
  })
  async handleStreamableHttp() {
    try {
      const response = await this.scope.runFlow('handle:streamable-http', this.rawInput);
      if (response) {
        this.respond(response);
      }
      this.next();
    } catch (error) {
      // FlowControl is expected control flow, not an error
      if (!(error instanceof FlowControl)) {
        this.logError(error, 'handleStreamableHttp');
      }
      throw error;
    }
  }

  @Stage('handleStatefulHttp', {
    filter: ({
      state: {
        required: { intent },
      },
    }) => intent === 'stateful-http',
  })
  async handleStatefulHttp() {
    try {
      const response = await this.scope.runFlow('handle:streamable-http', this.rawInput);
      if (response) {
        this.respond(response);
      }
      this.next();
    } catch (error) {
      // FlowControl is expected control flow, not an error
      if (!(error instanceof FlowControl)) {
        this.logError(error, 'handleStatefulHttp');
      }
      throw error;
    }
  }

  @Stage('handleStatelessHttp', {
    filter: ({
      state: {
        required: { intent },
      },
    }) => intent === 'stateless-http',
  })
  async handleStatelessHttp() {
    try {
      const response = await this.scope.runFlow('handle:stateless-http', this.rawInput);
      if (response) {
        this.respond(response);
      }
      this.handled();
    } catch (error) {
      // FlowControl is expected control flow, not an error
      if (!(error instanceof FlowControl)) {
        this.logError(error, 'handleStatelessHttp');
      }
      throw error;
    }
  }

  /** A relayed DELETE runs on the session's owner, so the owner names itself, as the transport flows do (#714). */
  @Stage('applyDeleteNodeHeaders', {
    filter: ({
      state: {
        required: { intent },
      },
    }) => intent === 'delete-session',
  })
  async applyDeleteNodeHeaders() {
    applyMachineIdHeader(this.rawInput.response);
  }

  @Stage('handleDeleteSession', {
    filter: ({
      state: {
        required: { intent },
      },
    }) => intent === 'delete-session',
  })
  async handleDeleteSession() {
    try {
      const { request } = this.rawInput;
      // Headers are normalized to lowercase by the adapter
      const sessionId = request[ServerRequestTokens.sessionId] ?? request.headers['mcp-session-id'];

      if (!sessionId || typeof sessionId !== 'string') {
        this.logger.warn(`[${this.requestId}] DELETE request without valid session ID`);
        this.respond(httpRespond.rpcError('No valid session ID provided'));
        return;
      }

      this.logger.info(`[${this.requestId}] DELETE session: ${sessionId.slice(0, 20)}...`);

      // Terminate the session - this unregisters the server AND adds to terminated set.
      // This prevents future non-initialize requests with this session ID from being accepted.
      // After re-initialization, the server may not be in the notification service's map
      // (resetForReinitialization doesn't re-register it), so wasRegistered can be false
      // for a session that has a live transport. We always proceed with transport cleanup.
      this.scope.notifications.terminateSession(sessionId);
      const termination = this.scope.notifications.terminationEpoch(sessionId);

      // Destroy the transport and the stored session. Public and anonymous sessions carry an empty token (#713).
      // Wherever the session is held, closing its transport stops its calls in flight; the DELETE answers 204
      // only once every instance holding it confirmed that (#1446).
      const authorization = request[ServerRequestTokens.auth] as Authorization | undefined;
      const transportService = this.scope.transportService;
      let unconfirmed: SessionEndUnconfirmedError | undefined;
      // A transport not found here or on the bus is already gone. Any other failure (a bus lookup, a close)
      // leaves it unknown whether the session still runs somewhere, so the end is not recorded as confirmed.
      let cleanupUncertain = false;
      if (authorization && transportService) {
        for (const protocol of ['streamable-http', 'sse'] as const) {
          try {
            await transportService.destroyTransporter(protocol, authorization.token ?? '', sessionId);
          } catch (error) {
            // Otherwise the transport may already be evicted or not found — non-critical
            if (error instanceof SessionEndUnconfirmedError) unconfirmed ??= error;
            else if (!(error instanceof InvalidTransportSessionError)) cleanupUncertain = true;
          }
        }
        for (const end of ['endSessionOnOtherInstances', 'deleteStoredSession'] as const) {
          try {
            await transportService[end](sessionId);
          } catch (error) {
            if (!(error instanceof SessionEndUnconfirmedError)) throw error;
            unconfirmed ??= error;
          }
        }
      }

      if (unconfirmed) {
        // Ended everywhere else, but an instance may still run the session's calls: retryable, never a 204
        this.logger.warn(
          `[${this.requestId}] Session ${sessionId.slice(0, 20)}... ended, unconfirmed by ${unconfirmed.holder}: ${unconfirmed.reason}`,
        );
        this.respond(
          httpRespond.json(
            {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32000, message: unconfirmed.getPublicMessage(), data: { code: unconfirmed.code } },
            },
            { status: unconfirmed.statusCode, headers: { 'Retry-After': String(unconfirmed.retryAfterSeconds) } },
          ),
        );
        return;
      }

      // What plugins kept under the session id (Remember's session memory) is released before the 204
      await this.scope.notifications.whenSessionEndSettled(sessionId);
      this.logger.info(`[${this.requestId}] Session terminated: ${sessionId.slice(0, 20)}...`);
      // Only a confirmed end makes a later DELETE of this id a 404; after an uncertain cleanup it tries again.
      if (cleanupUncertain) {
        this.logger.warn(`[${this.requestId}] Session ${sessionId.slice(0, 20)}... ended, transport cleanup uncertain`);
      } else {
        this.scope.notifications.markSessionEnded(sessionId, termination);
      }
      this.respond(httpRespond.noContent());
    } catch (error) {
      // FlowControl is expected control flow, not an error
      if (!(error instanceof FlowControl)) {
        this.logError(error, 'handleDeleteSession');
      }
      throw error;
    }
  }

  @Stage('finalize')
  async finalize() {
    const { request } = this.rawInput;
    const duration = Date.now() - this.requestStartTime;
    const intent = this.state.get('intent') ?? 'unknown';

    this.logger.info(`[${this.requestId}] ◀ ${request.method} ${request.path} completed in ${duration}ms`, {
      requestId: this.requestId,
      method: request.method,
      path: request.path,
      duration,
      intent,
    });
  }

  /**
   * Log an error that occurred during request processing.
   * Called from stage handlers that catch errors.
   */
  private logError(error: unknown, context?: string) {
    const { request } = this.rawInput;
    const duration = Date.now() - this.requestStartTime;

    // Extract error details - handle various error shapes
    const errorMessage = errorTextForLog(error instanceof Error ? error.message : String(error));
    const errorName = error instanceof Error ? error.name : 'UnknownError';
    const errorStack = error instanceof Error ? stackForLog(error.stack) : undefined;
    const body = request.body as Record<string, unknown> | undefined;

    // For errors with empty messages, try to extract more info
    const errorCode = (error as { code?: string | number })?.code;
    const errorCause = (error as { cause?: unknown })?.cause;

    // Log comprehensive error info including stack trace
    this.logger.error(
      `[${this.requestId}] ✖ ${request.method} ${request.path} failed${
        context ? ` in ${context}` : ''
      } after ${duration}ms: ${errorMessage || '(no message)'}`,
      {
        requestId: this.requestId,
        method: request.method,
        path: request.path,
        duration,
        context,
        error: {
          name: errorName,
          message: errorMessage || '(no message)',
          code: errorCode,
          cause: errorCause instanceof Error ? errorTextForLog(errorCause.message) : errorCause,
          stack: errorStack,
        },
        request: {
          userAgent: (request.headers?.['user-agent'] as string)?.slice(0, 50),
          sessionId: (request.headers?.['mcp-session-id'] as string)?.slice(0, 20),
          contentType: textForLog(request.headers?.['content-type']),
          bodyMethod: textForLog(body?.['method']),
          bodyId: idForLog(body?.['id']),
        },
        state: {
          intent: this.state.get('intent'),
          hasVerifyResult: !!this.state.get('verifyResult'),
        },
      },
    );
  }
}
