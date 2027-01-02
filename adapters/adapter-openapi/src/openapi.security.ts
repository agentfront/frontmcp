import {
  createSecurityContext,
  RequestBuildError,
  SecurityResolver,
  type McpOpenAPITool,
  type ParameterMapper,
  type ResolvedSecurity,
  type SecurityContext,
  type SecurityParameterInfo,
} from 'mcp-from-openapi';

import { PublicMcpError, type FrontMcpContext } from '@frontmcp/sdk';

import {
  holdsCredential,
  isCookieHeader,
  NO_CHOICE,
  resolveCallerCredentials,
  type PlacedCredentials,
} from './openapi.call-credentials';
import type { OpenApiAdapterOptions } from './openapi.types';

/**
 * Security scheme information extracted from OpenAPI spec
 */
export interface SecuritySchemeInfo {
  name: string;
  type: string;
  scheme?: string;
  in?: string;
  description?: string;
}

/**
 * Security validation result
 */
export interface SecurityValidationResult {
  valid: boolean;
  missingMappings: string[];
  warnings: string[];
  securityRiskScore: 'low' | 'medium' | 'high';
}

/**
 * Resolve security context from FrontMCP context with support for multiple auth providers
 *
 * @param tool - OpenAPI tool to resolve security for
 * @param ctx - FrontMCP request context with authInfo, sessionId, traceId, etc.
 * @param options - Adapter options with auth configuration
 * @returns Security context for resolver
 */
export async function createSecurityContextFromAuth(
  tool: McpOpenAPITool,
  ctx: FrontMcpContext,
  options: Pick<
    OpenApiAdapterOptions,
    'securityResolver' | 'authProviderMapper' | 'staticAuth' | 'passthroughCallerToken'
  >,
): Promise<SecurityContext> {
  return securityContextOf(tool, ctx, options, new Map());
}

/** The merged context; `returned` gets what each function of `authProviderMapper` returned, by security scheme. */
async function securityContextOf(
  tool: McpOpenAPITool,
  ctx: FrontMcpContext,
  options: Parameters<typeof createSecurityContextFromAuth>[2],
  returned: Map<string, string>,
): Promise<SecurityContext> {
  // 1. Use custom security resolver if provided (highest priority)
  if (options.securityResolver) {
    return await options.securityResolver(tool, ctx);
  }

  // 2. Use auth provider mapper if provided
  if (options.authProviderMapper) {
    const context: Partial<SecurityContext> = {};

    // Find all security schemes used by this tool
    const securitySchemes = new Set<string>();
    for (const mapper of tool.mapper) {
      if (mapper.security?.scheme) {
        securitySchemes.add(mapper.security.scheme);
      }
    }

    // Map each security scheme to its auth provider
    // Process all schemes - first matching token for each auth type (jwt, apiKey, basic, oauth2Token)
    for (const scheme of securitySchemes) {
      const given = options.authProviderMapper[scheme];
      // Every object has a `toString`, which is no function for a scheme of that name
      const authExtractor = given === Reflect.get(Object.prototype, scheme) ? undefined : given;
      if (authExtractor) {
        try {
          const token = authExtractor(ctx);

          // Validate return type - must be string or undefined/null
          if (token !== undefined && token !== null && typeof token !== 'string') {
            throw new Error(
              `authProviderMapper['${scheme}'] must return a string or undefined, ` + `but returned: ${typeof token}`,
            );
          }

          // Reject empty string tokens explicitly - indicates misconfiguration
          if (token === '') {
            throw new Error(
              `authProviderMapper['${scheme}'] returned empty string. ` +
                `Return undefined/null if no token is available, or provide a valid token.`,
            );
          }

          if (token) {
            returned.set(scheme, token);
            // Route token to correct context field based on scheme type
            // Look up the scheme info from the mapper to determine type
            const schemeMapper = tool.mapper.find((m) => m.security?.scheme === scheme);
            const schemeType = schemeMapper?.security?.type?.toLowerCase();
            const httpScheme = schemeMapper?.security?.httpScheme?.toLowerCase();

            // Route based on security scheme type (first token for each type wins)
            if (schemeType === 'apikey') {
              if (!context.apiKey) {
                context.apiKey = token;
              }
            } else if (schemeType === 'http' && httpScheme === 'basic') {
              if (!context.basic) {
                context.basic = token;
              }
            } else if (schemeType === 'oauth2') {
              if (!context.oauth2Token) {
                context.oauth2Token = token;
              }
            } else {
              // Default to jwt for http bearer and unknown types
              if (!context.jwt) {
                context.jwt = token;
              }
            }
            // Continue checking other schemes - don't break
            // This allows validation to see all configured providers
          }
        } catch (err) {
          // Re-throw validation errors as-is
          if (err instanceof Error && err.message.includes('authProviderMapper')) {
            throw err;
          }
          // Wrap other errors with context
          const errorMessage = err instanceof Error ? err.message : String(err);
          throw new Error(`authProviderMapper['${scheme}'] threw an error: ${errorMessage}`, { cause: err });
        }
      }
    }

    // 3. staticAuth answers for every credential no mapper function returned (a mapped value wins).
    if (hasStaticAuth(options)) {
      return createSecurityContext({ ...options.staticAuth, ...context });
    }

    // If no provider returned a credential, send nothing: the caller's own token is forwarded
    // only when the server opted in with `passthroughCallerToken` (never implicitly).
    const hasAnyAuth = context.jwt || context.apiKey || context.basic || context.oauth2Token;
    if (!hasAnyAuth && options.passthroughCallerToken === true) {
      const callerToken = getCallerToken(ctx);
      if (callerToken) {
        context.jwt = callerToken;
      }
    }

    return createSecurityContext(context);
  }

  // 3. Use static auth if provided
  if (hasStaticAuth(options)) {
    return createSecurityContext(options.staticAuth);
  }

  // 4. No credential source: forward the caller's token only when explicitly enabled.
  // The caller's token was issued for this MCP server, not for the API (token passthrough).
  if (options.passthroughCallerToken === true) {
    return createSecurityContext({ jwt: getCallerToken(ctx) });
  }
  return createSecurityContext({});
}

/** Whether `staticAuth` holds any credential entry (an empty object is treated as absent). */
function hasStaticAuth(
  options: Pick<OpenApiAdapterOptions, 'staticAuth'>,
): options is { staticAuth: Partial<SecurityContext> } {
  return !!options.staticAuth && Object.keys(options.staticAuth).length > 0;
}

/**
 * The bearer token the MCP client presented to this server, for `passthroughCallerToken`.
 */
function getCallerToken(ctx: FrontMcpContext): string | undefined {
  const authToken: unknown = ctx.authInfo?.token;
  if (authToken === undefined || authToken === null || authToken === '') {
    return undefined;
  }
  // Validate type before use to prevent non-string values
  if (typeof authToken !== 'string') {
    throw new Error(`authInfo.token must be a string, but got: ${typeof authToken}`);
  }
  return authToken;
}

/**
 * Extract all security schemes used by a set of tools
 *
 * @param tools - OpenAPI tools
 * @returns Set of security scheme names
 */
export function extractSecuritySchemes(tools: McpOpenAPITool[]): Set<string> {
  const schemes = new Set<string>();

  for (const tool of tools) {
    for (const mapper of tool.mapper) {
      if (mapper.security?.scheme) {
        schemes.add(mapper.security.scheme);
      }
    }
  }

  return schemes;
}

/**
 * The operations the document requires a credential for that are called without one, by the name of each security scheme
 * they require. The generator leaves out a requirement whose scheme is not defined. When the document defines none at
 * all, the operation still makes a tool, with no place for a credential: `staticAuth`, `authProviderMapper` and
 * `securityResolver` only fill the schemes a tool has.
 */
export function operationsWithoutScheme(tools: McpOpenAPITool[], document: unknown): Map<string, string[]> {
  const { paths = {}, security: ofDocument } = (document ?? {}) as SecuredDocument;
  const operations = new Map<string, string[]>();
  for (const { metadata } of tools) {
    // An empty list: the operation has requirements, or says it has none, and no scheme is left of them
    if (metadata.security?.length !== 0) continue;
    const { path, method } = metadata;
    const own = (paths[path]?.[method] ?? paths[path]?.['additionalOperations']?.[method])?.security;
    // Without validation the document's can be one requirement that is in no list (`security: { login: [] }`)
    const requirements = Array.isArray(own) ? own : [ofDocument].flat();
    const schemes = requirements.filter(isRequirement).map((requirement) => Object.keys(requirement));
    // `{}` is a call without a credential, which the API takes
    if (schemes.some((names) => names.length === 0)) continue;
    for (const scheme of new Set(schemes.flat())) {
      operations.set(scheme, [...(operations.get(scheme) ?? []), `${method.toUpperCase()} ${path}`]);
    }
  }
  return operations;
}

function isRequirement(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The parts of an OpenAPI document that hold security requirements. */
interface SecuredDocument {
  security?: unknown;
  paths?: Record<string, Record<string, SecuredOperation & Record<string, SecuredOperation>>>;
}

interface SecuredOperation {
  security?: unknown;
}

/** The security schemes a set of tools uses, by name, as their mapper entries describe them. */
function describeSecuritySchemes(tools: McpOpenAPITool[]): Map<string, SecurityParameterInfo> {
  const schemes = new Map<string, SecurityParameterInfo>();
  for (const tool of tools) {
    for (const mapper of tool.mapper) {
      if (mapper.security?.scheme && !schemes.has(mapper.security.scheme)) {
        schemes.set(mapper.security.scheme, mapper.security);
      }
    }
  }
  return schemes;
}

/** The request parameter each security scheme's credential goes in (header, query or cookie), by scheme name. */
function schemeParametersOf(tools: McpOpenAPITool[]): Map<string, ParameterMapper> {
  const parameters = new Map<string, ParameterMapper>();
  for (const tool of tools) {
    for (const mapper of tool.mapper) {
      const scheme = mapper.security?.scheme;
      if (scheme && !parameters.has(scheme)) parameters.set(scheme, mapper);
    }
  }
  return parameters;
}

/**
 * How a scheme with no `authProviderMapper` entry gets its credential from the request's own headers:
 * `'static'` when `additionalHeaders` carries it, `'per-request'` when `headersMapper` may set it (a
 * header or cookie scheme; it cannot set a query parameter), or `undefined` when neither can.
 * `firstCompleteRequest` then checks each request as built.
 */
function headerCredentialSource(
  parameter: ParameterMapper | undefined,
  options: Pick<OpenApiAdapterOptions, 'additionalHeaders' | 'headersMapper'>,
): 'static' | 'per-request' | undefined {
  if (!parameter) return undefined;
  if (isInAdditionalHeaders(parameter, options)) return 'static';
  if (options.headersMapper && (parameter.type === 'header' || parameter.type === 'cookie')) return 'per-request';
  return undefined;
}

/** Whether `additionalHeaders` have the credential of an entry; `false` only if they replace it with none. */
function isInAdditionalHeaders(
  entry: ParameterMapper,
  options: Pick<OpenApiAdapterOptions, 'additionalHeaders'>,
): boolean | undefined {
  const headers = new Headers(options.additionalHeaders ?? {});
  const value = entry.type === 'query' ? null : headers.get(entry.type === 'cookie' ? 'cookie' : entry.key);
  if (value === null) return undefined;
  if (carriesSchemeParameter(entry, new URL('http://startup.invalid/'), headers)) return true;
  return entry.type === 'cookie' || !holdsCredential(value) ? false : undefined;
}

/**
 * Whether the caller's own token (`passthroughCallerToken`) can be a scheme's credential. It is
 * sent as the bearer token (`jwt`), which only an HTTP bearer scheme reads: an API key, basic,
 * OAuth2 or OpenID Connect scheme gets nothing from it.
 */
function isBearerScheme(security: Pick<SecurityParameterInfo, 'type' | 'httpScheme'> | undefined): boolean {
  if (!security || security.type !== 'http') return false;
  return (security.httpScheme ?? 'bearer').toLowerCase() === 'bearer';
}

/** The `SecurityContext` field that carries a scheme's credential, for examples in messages. */
function credentialFieldOf(security: Pick<SecurityParameterInfo, 'type' | 'httpScheme'> | undefined): string {
  if (security?.type === 'apiKey') return 'apiKey';
  if (security?.type === 'oauth2' || security?.type === 'openIdConnect') return 'oauth2Token';
  if (security?.type === 'http' && security.httpScheme?.toLowerCase() === 'basic') return 'basic';
  return 'jwt';
}

/** The entry of a `SecurityContext` for a scheme, for examples in messages: an API key by its header or parameter. */
function credentialExampleOf(security: SecurityParameterInfo | undefined, value: string): string {
  if (security?.type === 'apiKey' && security.apiKeyName) return `apiKeys: { '${security.apiKeyName}': ${value} }`;
  return `${credentialFieldOf(security)}: ${value}`;
}

/**
 * The startup error for security schemes that no credential option covers, with a suggestion for
 * each: an `authProviderMapper` function (it receives the request context), `securityResolver`,
 * `staticAuth`, and `passthroughCallerToken` only for the HTTP bearer schemes it can fill.
 */
export function formatMissingSecurityMappingsError(
  adapterName: string,
  tools: McpOpenAPITool[],
  missingMappings: string[],
): string {
  const schemes = describeSecuritySchemes(tools);
  const fieldOf = (scheme: string) => credentialFieldOf(schemes.get(scheme));
  const first = schemes.get(missingMappings[0] ?? '');
  const bearerSchemes = missingMappings.filter((scheme) => isBearerScheme(schemes.get(scheme)));
  const lines = [
    `[OpenAPI Adapter: ${adapterName}] Invalid security configuration.`,
    `Missing auth provider mappings for security schemes: ${missingMappings.join(', ')}`,
    '',
    'Your OpenAPI spec requires these security schemes, but no credential option covers them.',
    '',
    'Add one of the following to your adapter configuration:',
    '',
    '1. authProviderMapper (recommended): a function per scheme that returns the credential issued for the API:',
    '   authProviderMapper: {',
    ...missingMappings.map((scheme) => `     '${scheme}': (ctx) => getApiCredential(ctx), // the ${fieldOf(scheme)}`),
    '   }',
    '',
    '2. securityResolver:',
    `   securityResolver: async (tool, ctx) => ({ ${credentialExampleOf(first, 'await getApiCredential(ctx)')} })`,
    '',
    '3. staticAuth (one credential for every caller):',
    `   staticAuth: { ${credentialExampleOf(first, 'process.env.API_CREDENTIAL')} }`,
  ];
  if (bearerSchemes.length > 0) {
    lines.push(
      '',
      `4. passthroughCallerToken: true, for the HTTP bearer schemes (${bearerSchemes.join(', ')}) only, and only if the API`,
      "   accepts the MCP client's own token (same issuer and audience). It sends nothing for other schemes, and is used",
      '   only without staticAuth, and when no authProviderMapper function returned a credential.',
    );
  }
  return lines.join('\n');
}

/** The error for a call that has not every credential its operation needs: it names the schemes that are missing. */
function authenticationRequiredError(
  tool: McpOpenAPITool,
  missing: ParameterMapper[],
  { passthroughCallerToken }: Pick<OpenApiAdapterOptions, 'passthroughCallerToken'>,
): Error {
  const required = missing.flatMap(({ security }) => (security ? [security] : []));
  const schemes = [...new Map(required.map((security) => [security.scheme, security])).values()];
  const schemesStr = schemes.map((security) => `${security.scheme} (${security.type})`).join(', ') || 'unknown';
  const first = schemes.find((security) => security.type !== 'mutualTLS');
  const bearerSchemes = schemes.filter(isBearerScheme).map((security) => security.scheme);
  const solutions = first
    ? [
        `  1. Add authProviderMapper: { '${first.scheme}': (ctx) => getApiCredential(ctx) }, returning the ${credentialFieldOf(first)} issued for the API`,
        `  2. Add securityResolver: async (tool, ctx) => ({ ${credentialExampleOf(first, 'await getApiCredential(ctx)')} })`,
        `  3. Add staticAuth: { ${credentialExampleOf(first, 'process.env.API_CREDENTIAL')} }`,
      ]
    : [
        '  1. Set clientCertificate in staticAuth or securityResolver, for a certificate that your HTTP client presents (either one turns passthroughCallerToken off)',
      ];
  if (bearerSchemes.length > 0) {
    const limits = `it fills ${bearerSchemes.join(', ')} only, only without staticAuth, and when no authProviderMapper function returned a credential`;
    solutions.push(
      passthroughCallerToken
        ? `  passthroughCallerToken is set: ${limits}`
        : `  4. Set passthroughCallerToken: true, only if the API accepts the MCP client's own token (${limits})`,
    );
  }
  return new Error(
    `Authentication required for tool '${tool.name}': no credential for its security schemes.\n` +
      `Required security schemes: ${schemesStr}\n` +
      `Solutions:\n` +
      solutions.join('\n'),
  );
}

/**
 * The `Authorization` scheme a security scheme's credential is sent with (lower case), or
 * `undefined` for an API key, whose header holds the bare key.
 */
function authorizationSchemeOf(security: SecurityParameterInfo | undefined): string | undefined {
  if (security?.type === 'http') return (security.httpScheme ?? 'bearer').toLowerCase();
  if (security?.type === 'oauth2' || security?.type === 'openIdConnect') return 'bearer';
  return undefined;
}

/**
 * Whether a request carries the parameter a security scheme's credential goes in. A header for an
 * HTTP, OAuth2 or OpenID Connect scheme must carry that scheme and a credential: `Bearer <token>` is
 * no HTTP Basic credential. A header API key only has to be present.
 */
function carriesSchemeParameter(mapper: ParameterMapper, url: URL, headers: Headers): boolean {
  if (mapper.type === 'query') return holdsCredential(url.searchParams.get(mapper.key) ?? '');
  if (mapper.type === 'cookie') {
    return (headers.get('cookie') ?? '').split(';').some((pair) => {
      const [name, ...value] = pair.trim().split('=');
      return name === mapper.key && holdsCredential(value.join('='));
    });
  }
  if (mapper.type !== 'header') return false;
  const value = headers.get(mapper.key)?.trim();
  if (!value || !holdsCredential(value)) return false;
  const scheme = authorizationSchemeOf(mapper.security);
  if (!scheme) return true;
  const space = value.indexOf(' ');
  return space > 0 && value.slice(0, space).toLowerCase() === scheme && value.slice(space + 1).trim() !== '';
}

/**
 * The first request that has every credential of the alternative it is built for. It is checked as built, after
 * `additionalHeaders` and `headersMapper`, so a credential those set counts.
 *
 * @throws Error `Authentication required for tool '…'` when there is none, before anything is sent
 */
export async function firstCompleteRequest<T extends { url: string; headers: Headers }>(
  tool: McpOpenAPITool,
  placed: AsyncIterable<PlacedCredentials> | Iterable<PlacedCredentials>,
  requestWith: (credentials: ResolvedSecurity) => T,
  options: Pick<OpenApiAdapterOptions, 'passthroughCallerToken'>,
): Promise<T> {
  let missing: ParameterMapper[] | undefined;
  let isReturnedGone = false;
  for await (const { credentials, needed, isComplete, returned } of placed) {
    // After a returned credential that a `headersMapper` took out, only the request without credentials is tried
    if (isReturnedGone && returned) continue;
    let request: T;
    try {
      request = requestWith(credentials);
    } catch (error) {
      // A `headersMapper` can fail without a header that only the first request had: the missing scheme says more
      if (!missing) throw error;
      continue;
    }
    const missingOf = needed.map((entries) => missingIn(entries, request, isComplete, credentials));
    if (missingOf.some((entries) => entries.length === 0)) return request;
    missing ??= missingOf.flat();
    isReturnedGone ||= missingIn(returned ?? [], request, true, credentials).length > 0;
  }
  throw authenticationRequiredError(tool, missing ?? tool.mapper, options);
}

/** The entries a request has no credential for. Where each has one, the one that is sent counts for all in its header. */
function missingIn(
  entries: ParameterMapper[],
  { url, headers }: { url: string; headers: Headers },
  isComplete: boolean,
  credentials: ResolvedSecurity,
): ParameterMapper[] {
  const parsedUrl = new URL(url);
  const cookieKeys = entries.flatMap(({ type, key }) => (type === 'cookie' ? [key] : []));
  const sentCookies = (headers.get('cookie') ?? '').split(';').map((pair) => pair.split('=')[0].trim());
  // The cookies of other schemes are no credential of one that is the `Cookie` header itself
  const isOfOthers = (entry: ParameterMapper) =>
    !isComplete && isCookieHeader(entry) && sentCookies.every((name) => cookieKeys.includes(name));
  const missing = entries.filter((entry) => !carriesSchemeParameter(entry, parsedUrl, headers) || isOfOthers(entry));
  // Only header names have no case: `sid` and `SID` are two cookies
  const placeOf = ({ type, key }: ParameterMapper) => `${type} ${type === 'header' ? key.toLowerCase() : key}`;
  const placed = new Headers(credentials.headers);
  // A text of any form is an API key, so in a header that was replaced, one counts for no other scheme
  const counts = ({ type, key, security }: ParameterMapper) =>
    type !== 'header' || security?.type !== 'apiKey' || headers.get(key) === placed.get(key);
  const carried = new Set(entries.filter((entry) => !missing.includes(entry) && counts(entry)).map(placeOf));
  return isComplete ? missing.filter((entry) => !carried.has(placeOf(entry))) : missing;
}

/**
 * Validate security configuration against OpenAPI security requirements
 *
 * @param tools - OpenAPI tools
 * @param options - Adapter options
 * @returns Validation result with errors and warnings
 */
export function validateSecurityConfiguration(
  tools: McpOpenAPITool[],
  options: Pick<
    OpenApiAdapterOptions,
    | 'securityResolver'
    | 'authProviderMapper'
    | 'staticAuth'
    | 'generateOptions'
    | 'securitySchemesInInput'
    | 'passthroughCallerToken'
    | 'additionalHeaders'
    | 'headersMapper'
  >,
): SecurityValidationResult {
  const result = validateCredentialSources(tools, options);
  // `securitySchemesInInput` and an `includeSecurityInInput` list let the model choose the credential
  // of the schemes they name, as `includeSecurityInInput: true` does for every scheme: the same risk.
  const schemesInInput = inputSecuritySchemes(options);
  if (schemesInInput !== 'all' && schemesInInput.size > 0) {
    const include = options.generateOptions?.includeSecurityInInput;
    const sources = [
      (options.securitySchemesInInput?.length ?? 0) > 0 ? 'securitySchemesInInput' : undefined,
      Array.isArray(include) && include.length > 0 ? 'an includeSecurityInInput list' : undefined,
    ].filter((source): source is string => source !== undefined);
    result.securityRiskScore = 'high';
    result.warnings.push(
      `SECURITY WARNING: ${sources.join(' and ')} ${sources.length > 1 ? 'are' : 'is'} enabled. The model provides the credential for security schemes ${[...schemesInInput].join(', ')} in tool inputs, used when the server supplies none. Credentials may be logged or exposed, and the model chooses whose account a call uses.`,
    );
  }
  return result;
}

/** `validateSecurityConfiguration` for the options that supply credentials, without `securitySchemesInInput`'s risk. */
function validateCredentialSources(
  tools: McpOpenAPITool[],
  options: Pick<
    OpenApiAdapterOptions,
    | 'securityResolver'
    | 'authProviderMapper'
    | 'staticAuth'
    | 'generateOptions'
    | 'securitySchemesInInput'
    | 'passthroughCallerToken'
    | 'additionalHeaders'
    | 'headersMapper'
  >,
): SecurityValidationResult {
  const result: SecurityValidationResult = {
    valid: true,
    missingMappings: [],
    warnings: [],
    securityRiskScore: 'low',
  };

  // Extract all security schemes used
  const securitySchemes = describeSecuritySchemes(tools);

  // If includeSecurityInInput is true, auth is provided by user for every scheme (high security risk).
  // A list names only some schemes; the others still need a credential source (checked below).
  const inputSchemes = inputSecuritySchemes(options);

  if (inputSchemes === 'all') {
    result.securityRiskScore = 'high';
    result.warnings.push(
      'SECURITY WARNING: includeSecurityInInput is enabled. Users will provide authentication directly in tool inputs (used for a scheme when the server supplies none). This increases security risk as credentials may be logged or exposed.',
    );
    // Don't validate mappings if security is in input
    return result;
  }

  // Check if we have custom security resolver (most flexible, low risk)
  if (options.securityResolver) {
    result.securityRiskScore = 'low';
    result.warnings.push(
      'INFO: Using custom securityResolver. Ensure your resolver properly validates and secures credentials from context.',
    );
    return result;
  }

  // Check if we have static auth (medium risk - static credentials)
  if (hasStaticAuth(options)) {
    result.securityRiskScore = 'medium';
    result.warnings.push(
      'SECURITY INFO: Using staticAuth with hardcoded credentials. Ensure credentials are stored securely (environment variables, secrets manager).',
    );
    // If static auth is provided, assume it covers all schemes
    return withPassthroughRisk(result, securitySchemes, options);
  }

  // Get schemes that will be provided via input (don't need mapping)
  const schemesInInput = inputSchemes;

  // Check authProviderMapper (low risk - context-based auth)
  if (options.authProviderMapper || schemesInInput.size > 0) {
    result.securityRiskScore = 'low';

    // Validate that all schemes have mappings (except those in input). A scheme without one is
    // covered only when passthroughCallerToken is the declared fallback, as it is at call time, and
    // only for an HTTP bearer scheme: the caller's token is sent as the bearer token, which an API
    // key, basic, OAuth2 or OpenID Connect scheme never reads.
    const passthroughFallback: string[] = [];
    // A scheme with no mapper entry is also covered when the request's own headers carry its
    // credential (`additionalHeaders`, or `headersMapper` for each request); the request-time check
    // (`firstCompleteRequest`) refuses an operation whose request ends up without it.
    const perRequestHeaders: string[] = [];
    const schemeParameters = schemeParametersOf(tools);
    for (const [scheme, security] of securitySchemes) {
      // Skip schemes that will be provided via input
      if (schemesInInput.has(scheme)) {
        continue;
      }
      // Check if there's a mapping for this scheme
      if (!options.authProviderMapper?.[scheme]) {
        const headerSource = headerCredentialSource(schemeParameters.get(scheme), options);
        if (headerSource === 'static') {
          continue;
        } else if (headerSource === 'per-request') {
          perRequestHeaders.push(scheme);
        } else if (options.passthroughCallerToken === true && isBearerScheme(security)) {
          passthroughFallback.push(scheme);
        } else {
          result.valid = false;
          result.missingMappings.push(scheme);
        }
      }
    }

    if (!result.valid) {
      result.warnings.push(
        `ERROR: Missing auth provider mappings for security schemes: ${result.missingMappings.join(', ')}`,
      );
    }

    if (perRequestHeaders.length > 0) {
      result.warnings.push(
        `INFO: Security schemes with no authProviderMapper entry (${perRequestHeaders.join(', ')}) take their credential from headersMapper. An operation that needs one of them, also beside other schemes, is refused when headersMapper doesn't set it.`,
      );
    }

    withPassthroughRisk(result, securitySchemes, options);
    if (passthroughFallback.length > 0) {
      result.warnings.push(
        `SECURITY WARNING: Security schemes with no authProviderMapper entry (${passthroughFallback.join(', ')}) get the MCP client's own token, because passthroughCallerToken is enabled, only without staticAuth, and when no authProviderMapper function returned a credential.`,
      );
    }
    return result;
  }

  // No auth configuration provided
  if (securitySchemes.size > 0 && options.passthroughCallerToken !== true) {
    const schemesStr = Array.from(securitySchemes.keys()).join(', ');
    result.securityRiskScore = 'medium';
    result.warnings.push(
      `SECURITY WARNING: No auth configuration provided, so the adapter has no credentials for the API (security schemes: ${schemesStr}). ` +
        `Operations that require authentication fail unless additionalHeaders or headersMapper sets their credential. The MCP client's own token is not forwarded: configure authProviderMapper, securityResolver or staticAuth, ` +
        `or set passthroughCallerToken: true if the API is meant to receive the caller's MCP token.`,
    );
  }

  // passthroughCallerToken alone: the caller's token fills only HTTP bearer schemes.
  const unfilled = [...securitySchemes].filter(([, security]) => !isBearerScheme(security)).map(([scheme]) => scheme);
  if (options.passthroughCallerToken === true && unfilled.length > 0) {
    result.securityRiskScore = 'medium';
    result.warnings.push(
      `SECURITY WARNING: The adapter has no credentials for the API for security schemes: ${unfilled.join(', ')}. ` +
        `passthroughCallerToken sends only a bearer token, which these schemes don't use, so operations that need one of them, also beside a bearer scheme, fail unless additionalHeaders or headersMapper sets its credential. ` +
        `Configure authProviderMapper, securityResolver or staticAuth for them.`,
    );
  }

  return withPassthroughRisk(result, securitySchemes, options);
}

/**
 * Whether `createSecurityContextFromAuth` can forward the caller's token: `passthroughCallerToken`
 * is set and nothing ahead of it always answers. A `securityResolver` always does, and so does
 * `staticAuth`, which also answers for every scheme an `authProviderMapper` returns nothing for.
 */
function canPassThroughCallerToken(
  options: Pick<OpenApiAdapterOptions, 'securityResolver' | 'staticAuth' | 'passthroughCallerToken'>,
): boolean {
  return options.passthroughCallerToken === true && !options.securityResolver && !hasStaticAuth(options);
}

/**
 * Scores the configuration HIGH, with a warning, when the caller's token can reach the API: when
 * it may be forwarded and a security scheme takes it, which only an HTTP bearer scheme does.
 */
function withPassthroughRisk(
  result: SecurityValidationResult,
  securitySchemes: Map<string, SecurityParameterInfo>,
  options: Pick<
    OpenApiAdapterOptions,
    'securityResolver' | 'authProviderMapper' | 'staticAuth' | 'passthroughCallerToken'
  >,
): SecurityValidationResult {
  const bearerSchemes = [...securitySchemes].filter(([, security]) => isBearerScheme(security));
  if (bearerSchemes.length === 0 || !canPassThroughCallerToken(options)) {
    return result;
  }
  const schemesStr = bearerSchemes.map(([scheme]) => scheme).join(', ');
  const when = options.authProviderMapper ? ' whenever no authProviderMapper function returns a credential' : '';
  result.securityRiskScore = 'high';
  result.warnings.push(
    `SECURITY WARNING: passthroughCallerToken is enabled. The MCP client's own token (ctx.authInfo.token) is sent to the API${when} for security schemes: ${schemesStr}. Only use this when the API accepts tokens issued for this MCP server.`,
  );
  return result;
}

/**
 * How `resolveToolSecurity` is used for one call.
 */
export interface ResolveToolSecurityRequest {
  /**
   * The tool's input: the credentials it carries for the schemes `generateOptions.includeSecurityInInput`
   * or `securitySchemesInInput` put there are resolved too, and used for a scheme only when the
   * server supplies none for it (a credential option here, `additionalHeaders` or `headersMapper`
   * after): the model chooses them, so a prompt injection could otherwise swap in another account.
   */
  input?: Record<string, unknown>;
  /** The cookie names of the API key schemes in the document (`cookieKeysOf`). */
  documentCookies?: ReadonlySet<string>;
}

/** The options a call takes its credentials from. */
type CredentialOptions = Pick<
  OpenApiAdapterOptions,
  | 'securityResolver'
  | 'authProviderMapper'
  | 'staticAuth'
  | 'passthroughCallerToken'
  | 'generateOptions'
  | 'securitySchemesInInput'
  | 'additionalHeaders'
>;

/**
 * Resolve security for an OpenAPI tool with validation
 *
 * A credential in `additionalHeaders` counts, but is not returned, and headers can still replace a returned one. So a
 * request builder of your own has to check its finished request for the credentials the operation needs, after
 * `additionalHeaders` and its own headers.
 *
 * @param tool - OpenAPI tool with mapper
 * @param ctx - FrontMCP request context with authInfo, sessionId, traceId, etc.
 * @param options - Adapter options with auth configuration
 * @param request - The call's input
 * @returns Resolved security (headers, query params, etc.)
 * @throws Error if a credential the operation needs is missing
 */
export async function resolveToolSecurity(
  tool: McpOpenAPITool,
  ctx: FrontMcpContext,
  options: CredentialOptions,
  request: ResolveToolSecurityRequest = {},
): Promise<ResolvedSecurity> {
  let missing: ParameterMapper[] | undefined;
  for await (const { credentials, needed, isComplete } of await placeCredentials(tool, ctx, options, request)) {
    if (isComplete) return credentials;
    const placed = requestWithCredentials(credentials, options);
    missing ??= needed.flatMap((entries) => missingIn(entries, placed, false, credentials));
  }
  throw authenticationRequiredError(tool, missing ?? tool.mapper, options);
}

/** A request with the credentials and `additionalHeaders` alone, to name what it lacks. */
function requestWithCredentials(
  { headers, query, cookies }: ResolvedSecurity,
  { additionalHeaders }: Pick<OpenApiAdapterOptions, 'additionalHeaders'>,
): { url: string; headers: Headers } {
  const placed = new Headers(headers);
  for (const [name, value] of Object.entries(cookies)) placed.append('Cookie', `${name}=${value}`);
  for (const [name, value] of Object.entries(additionalHeaders ?? {})) placed.set(name, value);
  return { url: `http://placed.invalid/?${new URLSearchParams(query)}`, headers: placed };
}

/** The credentials to build the request of a call with, in this order, for `firstCompleteRequest`. */
export async function placeCredentials(
  tool: McpOpenAPITool,
  ctx: FrontMcpContext,
  options: CredentialOptions,
  request: ResolveToolSecurityRequest,
): Promise<AsyncIterable<PlacedCredentials>> {
  const returned = new Map<string, string>();
  const securityContext = await securityContextOf(tool, ctx, options, returned);
  const hasReturned = returned.size > 0;
  return resolveCallerCredentials(tool.mapper, {
    returned,
    fallback: hasReturned ? (options.staticAuth ?? {}) : securityContext,
    fromInput: await resolveInputSecurity(tool, request.input ?? {}, options, new SecurityResolver()),
    isInHeaders: (entry) => isInAdditionalHeaders(entry, options),
    isReplaced: ({ type, key }) =>
      type !== 'query' && new Headers(options.additionalHeaders).has(type === 'cookie' ? 'cookie' : key),
    documentCookies: (hasReturned && request.documentCookies) || new Set(),
  });
}

/**
 * The security schemes whose credential the tool input carries: `'all'` for
 * `generateOptions.includeSecurityInInput: true`, otherwise the schemes an `includeSecurityInInput`
 * list and `securitySchemesInInput` name (possibly none).
 */
export function inputSecuritySchemes(
  options: Pick<OpenApiAdapterOptions, 'generateOptions' | 'securitySchemesInInput'>,
): 'all' | ReadonlySet<string> {
  const include = options.generateOptions?.includeSecurityInInput;
  if (include === true) return 'all';
  return new Set([...(Array.isArray(include) ? include : []), ...(options.securitySchemesInInput ?? [])]);
}

/** Whether the tool input carries the credential of a scheme (`includeSecurityInInput` / `securitySchemesInInput`). */
export function isInputScheme(
  scheme: string,
  options: Pick<OpenApiAdapterOptions, 'generateOptions' | 'securitySchemesInInput'>,
): boolean {
  const schemes = inputSecuritySchemes(options);
  return schemes === 'all' || schemes.has(scheme);
}

/** The cookie names of the API key schemes in a document, also of those that no operation of a tool takes. */
export function cookieKeysOf(document: unknown): Set<string> {
  const { components } = (document ?? {}) as { components?: { securitySchemes?: Record<string, DocumentedScheme> } };
  const schemes = Object.values(components?.securitySchemes ?? {});
  return new Set(schemes.flatMap((scheme) => (scheme?.in === 'cookie' && scheme.name ? [scheme.name] : [])));
}

interface DocumentedScheme {
  in?: string;
  name?: string;
}

/** The credential a scheme reads, for a value the tool input carries (a leading `Bearer ` / `Basic ` is dropped). */
function inputCredentialContext(security: SecurityParameterInfo, value: string): SecurityContext | undefined {
  const bare = value.replace(/^(?:bearer|basic)\s+/i, '');
  if (security.type === 'apiKey') {
    return security.apiKeyName ? { apiKeys: { [security.apiKeyName]: value } } : { apiKey: value };
  }
  if (security.type === 'oauth2' || security.type === 'openIdConnect') return { oauth2Token: bare };
  if (security.type === 'http') {
    const httpScheme = (security.httpScheme ?? 'bearer').toLowerCase();
    if (httpScheme === 'bearer') return { jwt: bare };
    if (httpScheme === 'basic') return { basic: bare };
  }
  return undefined;
}

/**
 * The credentials the tool input carries for the schemes `generateOptions.includeSecurityInInput`
 * or `securitySchemesInInput` put there (as an argument named after the scheme), resolved into the
 * header, query parameter or cookie each scheme uses, as a credential from any other source is. By the name of the
 * scheme; one that nothing is placed for, or no credential such as `Bearer `, is left out.
 *
 * @throws PublicMcpError `INVALID_HEADER_VALUE` for a credential its header or cookie can't carry, or one with control
 * characters
 */
async function resolveInputSecurity(
  tool: McpOpenAPITool,
  input: Record<string, unknown>,
  options: Pick<OpenApiAdapterOptions, 'generateOptions' | 'securitySchemesInInput'>,
  securityResolver: SecurityResolver,
): Promise<Map<string, ResolvedSecurity>> {
  const fromInput = new Map<string, ResolvedSecurity>();
  for (const mapper of tool.mapper) {
    const security = mapper.security;
    if (!security || !isInputScheme(security.scheme, options)) continue;
    const value = input[mapper.inputKey];
    if (typeof value !== 'string' || value === '') continue;
    const refuse = (problem: string): never => {
      throw new PublicMcpError(`Invalid value for '${mapper.inputKey}': ${problem}`, 'INVALID_HEADER_VALUE', 400);
    };
    // eslint-disable-next-line no-control-regex
    if (/[\r\n\x00\f\v]/.test(value)) refuse('contains control characters (possible header injection attack)');
    const context = inputCredentialContext(security, value);
    if (!context) continue;
    const alone = { ...mapper, security: { ...security, ...NO_CHOICE } };
    const one = await securityResolver.resolve([alone], createSecurityContext(context)).catch((error: unknown) => {
      if (error instanceof RequestBuildError) refuse(`contains characters a ${mapper.type} cannot carry`);
      throw error;
    });
    const texts = Object.values({ ...one.headers, ...one.query, ...one.cookies });
    if (texts.some(holdsCredential)) fromInput.set(security.scheme, one);
  }
  return fromInput;
}
