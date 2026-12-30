import {
  createSecurityContext,
  SecurityResolver,
  type McpOpenAPITool,
  type ParameterMapper,
  type ResolvedSecurity,
  type SecurityContext,
  type SecurityParameterInfo,
} from 'mcp-from-openapi';

import { PublicMcpError, type FrontMcpContext } from '@frontmcp/sdk';

import {
  alternativesOf,
  askingOnce,
  holdsCredential,
  mergeSecurity,
  ownValue,
  resolveCallerCredentials,
  type CredentialEntry,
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
      const authExtractor = extractorOf(scheme, options);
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

/** The function of `authProviderMapper` for a scheme. Every object has a `toString`, which is none. */
function extractorOf(scheme: string, { authProviderMapper }: Pick<OpenApiAdapterOptions, 'authProviderMapper'>) {
  const given = authProviderMapper?.[scheme];
  return given === Reflect.get(Object.prototype, scheme) ? undefined : given;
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
 * `assertRequestHasCredential` then checks each request as built.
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
  if (security?.type === 'http' && !isBearerScheme(security)) return 'customResolver';
  return 'jwt';
}

/**
 * The entry of a `SecurityContext` for a scheme, for examples in messages: an API key by its header or parameter, and a
 * function for digest and other schemes whose header is made for each request.
 */
function credentialExampleOf(security: SecurityParameterInfo | undefined, value: string): string {
  if (security?.type === 'apiKey' && security.apiKeyName) return `apiKeys: { '${security.apiKeyName}': ${value} }`;
  const field = credentialFieldOf(security);
  return field === 'customResolver' ? `${field}: () => authorizationHeader()` : `${field}: ${value}`;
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
  const exampleOf = (value: string) => credentialExampleOf(schemes.get(missingMappings[0] ?? ''), value);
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
    ...missingMappings.map((scheme) =>
      fieldOf(scheme) === 'customResolver'
        ? `     // '${scheme}' takes no such function: use securityResolver`
        : `     '${scheme}': (ctx) => getApiCredential(ctx), // the ${fieldOf(scheme)}`,
    ),
    '   }',
    '',
    '2. securityResolver:',
    `   securityResolver: async (tool, ctx) => ({ ${exampleOf('await getApiCredential(ctx)')} })`,
    '',
    '3. staticAuth (one credential for every caller):',
    `   staticAuth: { ${exampleOf('process.env.API_CREDENTIAL')} }`,
  ];
  if (bearerSchemes.length > 0) {
    lines.push(
      '',
      `4. passthroughCallerToken: true, for the HTTP bearer schemes (${bearerSchemes.join(', ')}) only, and only if the API`,
      "   accepts the MCP client's own token (same issuer and audience). It sends nothing for other schemes.",
    );
  }
  return lines.join('\n');
}

/**
 * The error for a call whose operation requires authentication. It names the schemes without a credential.
 */
function authenticationRequiredError(tool: McpOpenAPITool, missing = requiredEntriesOf(tool)): Error {
  const schemes = [...new Map(missing.map(({ security }) => [security.scheme, security])).values()];
  const schemesStr = schemes.map((security) => `${security.scheme} (${security.type})`).join(', ') || 'unknown';
  const first = schemes[0];
  const firstScheme = first?.scheme ?? 'BearerAuth';
  const field = credentialFieldOf(first);
  const bearerSchemes = schemes.filter(isBearerScheme).map((security) => security.scheme);
  const solutions = [
    field === 'customResolver'
      ? `  1. '${firstScheme}' takes no authProviderMapper function: use one of the next two`
      : `  1. Add authProviderMapper: { '${firstScheme}': (ctx) => getApiCredential(ctx) }, returning the ${field} issued for the API`,
    `  2. Add securityResolver: async (tool, ctx) => ({ ${credentialExampleOf(first, 'await getApiCredential(ctx)')} })`,
    `  3. Add staticAuth: { ${credentialExampleOf(first, 'process.env.API_CREDENTIAL')} }`,
  ];
  if (bearerSchemes.length > 0) {
    solutions.push(
      `  4. Set passthroughCallerToken: true, only if the API accepts the MCP client's own token (it fills ${bearerSchemes.join(', ')} only)`,
    );
  }
  return new Error(
    `Authentication required for tool '${tool.name}': no credential for its security schemes.\n` +
      `Required security schemes: ${schemesStr}\n` +
      `Solutions:\n` +
      solutions.join('\n'),
  );
}

/** The mapper entries of an operation's security schemes. */
function requiredEntriesOf(tool: McpOpenAPITool): CredentialEntry[] {
  return tool.mapper.filter(
    (entry): entry is CredentialEntry =>
      entry.security !== undefined && (entry.required === true || entry.security.alternatives !== undefined),
  );
}

/** The names of the tools whose operation needs several credentials for one call. */
export function toolsWithSeveralCredentials(tools: McpOpenAPITool[]): string[] {
  const needsSeveral = (needed: CredentialEntry[]) => new Set(needed.map(({ security }) => security.scheme)).size > 1;
  return tools
    .filter((tool) => alternativesOf(requiredEntriesOf(tool), true).some(needsSeveral))
    .map(({ name }) => name);
}

/** Whether one alternative of an operation has all its credentials. `{}` and a client certificate alone need none. */
function isComplete(
  tool: McpOpenAPITool,
  hasCredential: (entry: CredentialEntry) => boolean,
  hasCertificate = true,
): boolean {
  const entries = requiredEntriesOf(tool);
  const certificates = entries.flatMap(({ security }) => security.clientCertificates ?? []);
  const isAlone = (index: number) => entries.every(({ security }) => security.alternatives?.includes(index) === false);
  if (hasCertificate && certificates.some(({ alternatives }) => alternatives.some(isAlone))) return true;
  if (entries.some(({ security }) => security.optional)) return true;
  return alternativesOf(entries, hasCertificate).some((needed) => needed.every(hasCredential));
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
  const value = sentCredentialOf(mapper, url, headers);
  if (value === undefined) return false;
  const scheme = mapper.type === 'header' ? authorizationSchemeOf(mapper.security) : undefined;
  if (!scheme) return true;
  const space = value.indexOf(' ');
  return space > 0 && value.slice(0, space).toLowerCase() === scheme && value.slice(space + 1).trim() !== '';
}

/** What a request has in the place of a scheme's credential, in any form; `undefined` for a blank text. */
function sentCredentialOf({ type, key }: ParameterMapper, url: URL, headers: Headers): string | undefined {
  if (type === 'query') return [url.searchParams.get(key) ?? ''].find(holdsCredential);
  if (type === 'header') return [headers.get(key)?.trim() ?? ''].find(holdsCredential);
  if (type !== 'cookie') return undefined;
  const cookies = (headers.get('cookie') ?? '').split(';').map((pair) => pair.trim().split('='));
  return cookies.flatMap(([name, ...value]) => (name === key ? [value.join('=')] : [])).find(holdsCredential);
}

/**
 * Refuse a request, before it is sent, when its operation requires authentication and the request
 * carries no credential for any of the operation's security schemes.
 *
 * `resolveToolSecurity` only checks that some credential source answered. That answer may not fit
 * the operation: `passthroughCallerToken` and a `staticAuth` holding only `jwt` fill the bearer
 * token, which an API key, basic, OAuth2 or OpenID Connect scheme never reads, so the request
 * would go out with no credential at all. The request is checked as built, after `additionalHeaders`
 * and `headersMapper`, so a key those set counts. An OpenAPI spec may accept any one of an
 * operation's schemes, so one is enough.
 *
 * With `sources`, a call is also refused where the caller's credential for its operation is missing, when
 * `additionalHeaders` or `staticAuth` fill another scheme of it.
 *
 * @throws Error `Authentication required for tool '…'`
 */
export function assertRequestHasCredential(
  tool: McpOpenAPITool,
  url: string,
  headers: Headers,
  sources?: CredentialSources,
): void {
  const entries = tool.mapper.filter(({ security }) => security);
  if (entries.length === 0) return;
  const parsedUrl = new URL(url);
  const required = entries.filter((mapper) => mapper.required === true);
  if (required.length > 0 && !required.some((mapper) => carriesSchemeParameter(mapper, parsedUrl, headers))) {
    throw authenticationRequiredError(tool);
  }
  if (sources?.options.requireAllCredentials) {
    const { staticAuth, securityResolver } = sources.options;
    const isSent = (entry: CredentialEntry) => carriesSchemeParameter(entry, parsedUrl, headers);
    const hasCertificate = staticAuth?.clientCertificate !== undefined || securityResolver !== undefined;
    if (isComplete(tool, isSent, hasCertificate)) return;
    throw authenticationRequiredError(
      tool,
      requiredEntriesOf(tool).filter((entry) => !isSent(entry)),
    );
  }
  const missing = sources ? missingOfCaller(tool, parsedUrl, headers, sources) : [];
  if (missing.length > 0) throw authenticationRequiredError(tool, missing);
}

/** What tells the caller's credentials in a request from the server's. */
export interface CredentialSources {
  options: Parameters<typeof resolveToolSecurity>[2] & Pick<OpenApiAdapterOptions, 'requireAllCredentials'>;
  /** The schemes that the caller gave a credential for (`ResolveToolSecurityRequest.given`). */
  given: ReadonlySet<string>;
  /** The headers of the request before `headersMapper`. */
  headersBefore: Headers;
}

/** The entries that the caller gave no credential for, where the request has only the server's for the others. */
function missingOfCaller(
  tool: McpOpenAPITool,
  url: URL,
  headers: Headers,
  { options, given, headersBefore }: CredentialSources,
): CredentialEntry[] {
  const isSent = (entry: CredentialEntry) => sentCredentialOf(entry, url, headers) !== undefined;
  if (isComplete(tool, isSent)) return [];
  const additional = new Headers(options.additionalHeaders ?? {});
  const isReplaced = ({ type, key }: CredentialEntry) =>
    type !== 'query' && additional.has(type === 'cookie' ? 'cookie' : key);
  const isGiven = (entry: CredentialEntry) => given.has(entry.security.scheme) && !isReplaced(entry);
  const isOfServer = (entry: CredentialEntry) =>
    !isGiven(entry) && sentCredentialOf(entry, url, headers) === sentCredentialOf(entry, url, headersBefore);
  const entries = requiredEntriesOf(tool);
  const sent = entries.filter(isSent);
  if (sent.length === 0 || !sent.every(isOfServer)) return [];
  return entries.filter((entry) => !isSent(entry) && !isGiven(entry) && isAskedOfCaller(entry.security, options));
}

/** Whether the options take the credential of a scheme from the caller. */
function isAskedOfCaller(security: SecurityParameterInfo, options: CredentialSources['options']): boolean {
  // `mcp-from-openapi` fills no HTTP scheme with one of these words in its name
  if (security.type === 'http' && /aws4|hmac|signature|hawk/i.test(security.scheme)) return false;
  return (
    options.securityResolver !== undefined ||
    extractorOf(security.scheme, options) !== undefined ||
    isInputScheme(security.scheme, options) ||
    (canPassThroughCallerToken(options) && isBearerScheme(security))
  );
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
    // (`assertRequestHasCredential`) refuses an operation whose request ends up without it.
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
        `INFO: Security schemes with no authProviderMapper entry (${perRequestHeaders.join(', ')}) take their credential from headersMapper. An operation that requires only them is refused when headersMapper sets none.`,
      );
    }

    withPassthroughRisk(result, securitySchemes, options);
    if (passthroughFallback.length > 0) {
      result.warnings.push(
        `SECURITY WARNING: Security schemes with no authProviderMapper entry (${passthroughFallback.join(', ')}) get the MCP client's own token, because passthroughCallerToken is enabled.`,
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
        `passthroughCallerToken sends only a bearer token, which these schemes don't use, so operations that require only them fail unless additionalHeaders or headersMapper sets their credential. ` +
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
  /**
   * The caller checks the request it builds with `assertRequestHasCredential` (after
   * `additionalHeaders` and `headersMapper`), so an operation is not refused here for a context with
   * no credential: a header those set, or an input credential, may still supply it.
   */
  deferCredentialCheck?: boolean;
  /** The cookie names of the API key schemes in the document (`cookieKeysOf`). */
  documentCookies?: ReadonlySet<string>;
  /** Gets the schemes that the caller gave a credential for; every scheme where a `securityResolver` returned one. */
  given?: Set<string>;
}

/**
 * Resolve security for an OpenAPI tool with validation
 *
 * @param tool - OpenAPI tool with mapper
 * @param ctx - FrontMCP request context with authInfo, sessionId, traceId, etc.
 * @param options - Adapter options with auth configuration
 * @param request - The call's input, and whether the caller checks the built request itself
 * @returns Resolved security (headers, query params, etc.)
 * @throws Error if security cannot be resolved
 */
export async function resolveToolSecurity(
  tool: McpOpenAPITool,
  ctx: FrontMcpContext,
  options: Pick<
    OpenApiAdapterOptions,
    | 'securityResolver'
    | 'authProviderMapper'
    | 'staticAuth'
    | 'passthroughCallerToken'
    | 'generateOptions'
    | 'securitySchemesInInput'
    | 'additionalHeaders'
    | 'headersMapper'
  >,
  request: ResolveToolSecurityRequest = {},
): Promise<ResolvedSecurity> {
  const securityResolver = new SecurityResolver();
  const returned = new Map<string, string>();
  const securityContext = await securityContextOf(tool, ctx, options, returned);

  // Validate that we have auth for this tool
  const hasAuth =
    securityContext.jwt ||
    securityContext.apiKey ||
    securityContext.basic ||
    securityContext.oauth2Token ||
    (securityContext.apiKeys && Object.keys(securityContext.apiKeys).length > 0) ||
    (securityContext.customHeaders && Object.keys(securityContext.customHeaders).length > 0);

  // Check if this tool requires security
  // A tool requires security ONLY if a mapper has security with required=true
  // Optional security schemes (required=false or undefined) should not block requests
  const requiresSecurity = tool.mapper.some((m) => m.security && m.required === true);

  // Credentials the tool input carries for its schemes (`includeSecurityInInput`,
  // `securitySchemesInInput`) count like any other, but only where the server supplies none: the
  // model chooses them. `additionalHeaders` and `headersMapper` set their headers over these too.
  const fromInput = await resolveInputSecurity(tool, request.input ?? {}, options, securityResolver);

  // A credential may still not fit the operation's schemes (a bearer token for an API-key scheme),
  // and a header `additionalHeaders` or `headersMapper` sets may supply one: a caller that builds the
  // request checks it with `assertRequestHasCredential` and defers this check.
  if (requiresSecurity && !hasAuth && fromInput.size === 0 && !request.deferCredentialCheck) {
    throw authenticationRequiredError(tool);
  }

  const entries = requiredEntriesOf(tool);
  for (const [scheme, text] of returned) if (holdsCredential(text)) request.given?.add(scheme);
  // The model chooses the input, so a text of it counts only where it is the one placed
  const withInput = (security: ResolvedSecurity) => {
    for (const entry of entries) {
      const input = fromInput.get(entry.security.scheme);
      if (input && placedIn(entry, input) === placedIn(entry, security)) request.given?.add(entry.security.scheme);
    }
    return security;
  };

  const sources = {
    returned,
    fromInput,
    isInHeaders: (entry: ParameterMapper) => isInAdditionalHeaders(entry, options),
    canBeCompleted: options.headersMapper !== undefined,
    documentCookies: request.documentCookies ?? new Set<string>(),
  };
  if (returned.size > 0) {
    const chosen = await resolveCallerCredentials(tool.mapper, { ...sources, staticAuth: options.staticAuth ?? {} });
    if (!chosen) throw authenticationRequiredError(tool);
    return withInput(chosen);
  }
  const customResolver = askingOnce(securityContext);
  // The resolver refuses some characters in these cookies, which the request has percent-encoded
  const fieldOf = (_: SecurityContext, name: keyof SecurityContext) => {
    if (name === 'customResolver') return customResolver;
    const field = name === 'cookies' ? undefined : securityContext[name];
    return typeof field === 'function' ? field.bind(securityContext) : field;
  };
  const withoutCookies = new Proxy<SecurityContext>({}, { get: fieldOf });
  const placed = await securityResolver.resolve(tool.mapper, withoutCookies);
  const own = { ...placed, cookies: { ...placed.cookies, ...securityContext.cookies } };
  const resolved = [...fromInput.values()].reduceRight((merged, input) => mergeSecurity(merged, input), own);
  if (!options.securityResolver && !canPassThroughCallerToken(options)) return withInput(resolved);

  const { jwt, apiKey, basic, oauth2Token, apiKeys } = securityContext;
  const texts = [jwt, apiKey, basic, oauth2Token, ...Object.values(apiKeys ?? {})];
  if (texts.some((text) => holdsCredential(text ?? '')) || entries.some((entry) => isPlaced(entry, own))) {
    const filled = entries.filter(({ security }) => options.securityResolver || isBearerScheme(security));
    for (const { security } of filled) request.given?.add(security.scheme);
  }
  // The resolver does not know `additionalHeaders`, and finds no alternative that needs a key of theirs
  const isEnough = (security: ResolvedSecurity) =>
    isComplete(tool, (entry) => sources.isInHeaders(entry) || isPlaced(entry, security));
  if (isEnough(resolved) || !entries.some(sources.isInHeaders)) return withInput(resolved);
  const staticAuth = { ...securityContext, customResolver };
  const chosen = await resolveCallerCredentials(tool.mapper, { ...sources, staticAuth });
  return withInput(chosen && isEnough(chosen) ? chosen : resolved);
}

function placedIn({ type, key }: CredentialEntry, { headers, query, cookies }: ResolvedSecurity): string | undefined {
  return ownValue(type === 'header' ? headers : type === 'query' ? query : cookies, key);
}

function isPlaced(entry: CredentialEntry, security: ResolvedSecurity): boolean {
  return holdsCredential(placedIn(entry, security) ?? '');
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
function isInputScheme(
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
 * @throws PublicMcpError `INVALID_HEADER_VALUE` for a credential with control characters, like any header parameter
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
    // eslint-disable-next-line no-control-regex
    if (/[\r\n\x00\f\v]/.test(value)) {
      throw new PublicMcpError(
        `Invalid value for '${mapper.inputKey}': contains control characters (possible header injection attack)`,
        'INVALID_HEADER_VALUE',
        400,
      );
    }
    const context = inputCredentialContext(security, value);
    if (!context) continue;
    const one = await securityResolver.resolve([mapper], createSecurityContext(context));
    const texts = Object.values({ ...one.headers, ...one.query, ...one.cookies });
    if (texts.some(holdsCredential)) fromInput.set(security.scheme, one);
  }
  return fromInput;
}
