/**
 * Token Endpoint — POST /oauth/token
 *
 * Who calls: Client (server-to-server).
 *
 * When: After getting the code (or for refresh).
 *
 * Purpose: Exchange authorization code + PKCE verifier for access token (and optional refresh token), or refresh an access token.
 */
/**
 * Typical parameter shapes
 *
 * /oauth/token (POST, application/x-www-form-urlencoded)
 *
 * For code exchange: grant_type=authorization_code, code, redirect_uri, client_id (and auth), code_verifier
 *
 * For refresh: grant_type=refresh_token, refresh_token, client_id (and auth)
 *
 * For a client acting for itself (`auth.clientCredentials`): grant_type=client_credentials, client auth, scope, resource
 *
 * For a JWT authorization grant (`auth.assertionGrants`, RFC 7523):
 * grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer, assertion, and for an ID-JAG (SEP-990) client auth and scope
 */
/**
 * Quick checklist (security & correctness)
 * - PKCE (S256) required for public clients (and basically for all).
 * - Use authorization code grant only (no implicit/hybrid).
 * - Rotate refresh tokens and bind them to client + user + scopes.
 * - Prefer private_key_jwt or mTLS for confidential clients.
 * - PAR + JAR recommended for higher security.
 * - Consider DPoP (proof-of-possession) to reduce token replay.
 * - Keep codes very short-lived (e.g., ≤60 s) and single-use.
 * - Publish discovery and JWKS, rotate keys safely.
 * - Decide JWT vs opaque access tokens; provide introspection if opaque.
 */

/**
 *
 * OAuth 2.0 Device Authorization Grant ("device code flow")
 * Who does what (at a glance)
 *
 * Device/TV/CLI (no browser)
 * Calls POST /oauth/device_authorization, shows the user a code + URL, and polls POST /oauth/token.
 *
 * User (on phone/laptop browser)
 * Visits the given verification_uri and authenticates using your normal OAuth login (whatever you already have). No new UI required beyond two tiny endpoints.
 *
 * Auth Server (you)
 * Stores the device transaction and, after the user authenticates, marks it as approved so the device's /oauth/token polling succeeds.
 *
 * Endpoints you need (only two "new" ones)
 *
 * POST /oauth/device_authorization ✅ (device calls)
 *
 * POST /oauth/token with grant urn:ietf:params:oauth:grant-type:device_code ✅ (device polls)
 *
 * GET /activate ➜ "UI handler" (user lands here from verification_uri — this just redirects into your existing /oauth/authorize)
 *
 * GET /activate/callback ➜ "UI handler" (your existing flow returns here after the user logs in; you flip the device record to approved and show a basic "All set" page)
 *
 * That's it. No pages with complex consent screens are required; reuse your normal /oauth/authorize
 */

import {
  assertionHeaderRefusalDescription,
  authorizationDetailsRefusal,
  checkAssertionHeader,
  clientAssertionAudiences,
  ID_JAG_NOT_REDEEMED_DESCRIPTION,
  JWT_BEARER_GRANT_TYPE,
  namesResource,
  readTokenRequestClient,
  requestedResources,
  resolveBasicClient,
  wagClientCredentials,
  wagErrorResponse,
  wagResourceOf,
  type ClientAssertionInput,
  type PresentedClientSecret,
  type WagEndpointRefusal,
  type WagErrorResponse,
} from '@frontmcp/auth';
import { GuardStorageUnavailableError } from '@frontmcp/guard';
import { internalZ as z } from '@frontmcp/lazy-zod';
import { randomUUID } from '@frontmcp/utils';

import {
  allowsPublicAccess,
  computeResource,
  enforceGlobalRateLimit,
  enforceIpFilter,
  Flow,
  FlowBase,
  getRequestBaseUrl,
  httpInputSchema,
  HttpJsonSchema,
  httpRespond,
  isPublicMode,
  NO_STORE_HEADERS,
  resourceUriMatches,
  StageHookOf,
  type FlowPlan,
  type FlowRunOptions,
  type ServerRequest,
} from '../../common';
import { oauthBasePath } from '../../flows/flow.http-path';
import { errorMessageForLog } from '../../logger/request-text';
import { appsForScopes } from '../app-grant';
import { dpopRequestUrl } from '../dpop-binding';
import type { LocalPrimaryAuth } from '../instances/instance.local-primary-auth';
import { redactingLogger } from '../wag/wag-log-redaction';

const inputSchema = httpInputSchema;

/**
 * Resolve the token-request parameters from a parsed-or-raw request body
 * (#473). Prefers the already-parsed `request.body` from the host's body
 * parser; when that is empty/missing (e.g. a hybrid Content-Type the parser
 * skipped, or a host that does not parse bodies) it falls back to parsing the
 * raw string body as `application/x-www-form-urlencoded` and then as JSON.
 *
 * Returns an empty object when nothing usable is present so the caller's zod
 * validation produces a precise field error rather than throwing.
 */
function coerceTokenRequestBody(request: ServerRequest): Record<string, unknown> {
  const body: unknown = request.body;

  // Already parsed into a non-empty object → use as-is (clean Content-Type).
  if (body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body as object).length > 0) {
    return body as Record<string, unknown>;
  }

  // Raw string body (parser skipped it) → try urlencoded, then JSON.
  if (typeof body === 'string' && body.length > 0) {
    return parseRawTokenBody(body);
  }

  // Empty object / null / undefined → let zod produce a precise field error.
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

/** Parse a raw string body as urlencoded form data, or JSON. */
function parseRawTokenBody(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  // JSON bodies can legitimately contain '=' (base64 padding in tokens/codes),
  // so detect a JSON-shaped body BEFORE applying the urlencoded heuristic —
  // otherwise URLSearchParams swallows the whole JSON string as one garbage key.
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const json: unknown = JSON.parse(trimmed);
      if (json && typeof json === 'object' && !Array.isArray(json)) {
        return json as Record<string, unknown>;
      }
    } catch {
      // not JSON — fall through to urlencoded
    }
  }
  // OAuth token requests are urlencoded by spec; a repeated parameter keeps every value, as a body parser does.
  if (raw.includes('=') || raw.includes('&')) {
    const out: Record<string, string | string[]> = {};
    for (const [key, value] of new URLSearchParams(raw)) {
      const earlier = Object.hasOwn(out, key) ? out[key] : undefined;
      if (earlier === undefined) out[key] = value;
      else if (Array.isArray(earlier)) earlier.push(value);
      else out[key] = [earlier, value];
    }
    if (Object.keys(out).length > 0) return out;
  }
  return {};
}

// RFC 7636 PKCE: code_verifier is 43–128 chars from ALPHA / DIGIT / "-" / "." / "_" / "~"
const pkceVerifierRegex = /^[A-Za-z0-9_.~-]{43,128}$/;

/** The protected resources the token is for (RFC 8707), in whatever form they arrived: each must be this server. */
const resourceParameter = z.unknown().optional();

const authorizationCodeGrant = z.object({
  grant_type: z.literal('authorization_code'),
  /** Authorization code returned from the /authorize step */
  code: z.string().min(1, 'code is required'),
  /** Must exactly match the redirect URI used when obtaining the code */
  redirect_uri: z.string().url(),
  /** Public client identifier */
  client_id: z.string().min(1),
  /** Client secret (confidential clients; also accepted via HTTP Basic). */
  client_secret: z.string().optional(),
  /** `urn:ietf:params:oauth:client-assertion-type:jwt-bearer` for a `private_key_jwt` client (RFC 7523) */
  client_assertion_type: z.string().optional(),
  /** The JWT a `private_key_jwt` client authenticates with (RFC 7523) */
  client_assertion: z.string().optional(),
  /** PKCE verifier bound to the code */
  code_verifier: z
    .string()
    .regex(pkceVerifierRegex, "code_verifier must be 43–128 chars of A–Z, a–z, 0–9, '-', '.', '_' or '~'"),
  resource: resourceParameter,
});

const refreshTokenGrant = z.object({
  grant_type: z.literal('refresh_token'),
  /** The refresh token */
  refresh_token: z.string().min(1, 'refresh_token is required'),
  /** Public client identifier */
  client_id: z.string().min(1),
  /** Client secret (confidential clients; also accepted via HTTP Basic). */
  client_secret: z.string().optional(),
  /** `urn:ietf:params:oauth:client-assertion-type:jwt-bearer` for a `private_key_jwt` client (RFC 7523) */
  client_assertion_type: z.string().optional(),
  /** The JWT a `private_key_jwt` client authenticates with (RFC 7523) */
  client_assertion: z.string().optional(),
  resource: resourceParameter,
});

const anonymousGrant = z.object({
  grant_type: z.literal('anonymous'),
  /** Public client identifier */
  client_id: z.string().min(1),
  resource: resourceParameter,
});

const clientCredentialsGrant = z.object({
  grant_type: z.literal('client_credentials'),
  client_id: z.string().min(1),
  client_secret: z.string().optional(),
  client_assertion_type: z.string().optional(),
  client_assertion: z.string().optional(),
  /** Space-delimited scopes; without it the token carries every scope the client may hold */
  scope: z.string().optional(),
  resource: resourceParameter,
});

const jwtBearerGrant = z.object({
  grant_type: z.literal(JWT_BEARER_GRANT_TYPE),
  /** The JWT authorization grant, such as an ID-JAG an enterprise identity provider issued for this server */
  assertion: z.string().min(1, 'assertion is required'),
  /** Required by the ID-JAG profile, checked once the assertion's typ has chosen it */
  client_id: z.string().min(1).optional(),
  client_secret: z.string().optional(),
  client_assertion_type: z.string().optional(),
  client_assertion: z.string().optional(),
  /** Space-delimited scopes, within those the ID-JAG names */
  scope: z.string().optional(),
  resource: resourceParameter,
});

const tokenRequestSchema = z.discriminatedUnion('grant_type', [
  anonymousGrant,
  authorizationCodeGrant,
  refreshTokenGrant,
  clientCredentialsGrant,
  jwtBearerGrant,
]);

type TokenRequest = z.infer<typeof tokenRequestSchema>;

const stateSchema = z.object({
  body: tokenRequestSchema.optional(),
  grantType: z
    .enum(['authorization_code', 'refresh_token', 'anonymous', 'client_credentials', JWT_BEARER_GRANT_TYPE])
    .optional(),
  isDefaultAuthProvider: z
    .boolean()
    .describe('No sign-in to run: no auth options, or public mode (the same configuration, written out)'),
  isOrchestrated: z.boolean().describe('If auth mode is orchestrated'),
  // The secrets of an HTTP Basic header: form-decoded, and as sent when that is another one
  basicSecrets: z.array(z.string()).optional(),
  // Token response data
  tokenResponse: z
    .object({
      access_token: z.string(),
      token_type: z.enum(['Bearer', 'DPoP']),
      expires_in: z.number(),
      refresh_token: z.string().optional(),
      scope: z.string().optional(),
      resource: z.string().optional(),
    })
    .optional(),
  // The thumbprint of the DPoP key the request proved (RFC 9449 §5): the issued token is bound to it
  dpopJkt: z.string().optional(),
  // Error data
  error: z.string().optional(),
  errorDescription: z.string().optional(),
});

const outputSchema = HttpJsonSchema;

const plan = {
  pre: ['checkIpFilter', 'acquireQuota', 'parseInput', 'validateInput', 'checkDpopProof'],
  execute: [
    'handleAuthorizationCodeGrant',
    'handleRefreshTokenGrant',
    'handleAnonymousGrant',
    'handleClientCredentialsGrant',
    'handleJwtBearerGrant',
    'buildTokenResponse',
  ],
  post: ['validateOutput'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'oauth:token': FlowRunOptions<
      OauthTokenFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'oauth:token' as const;
const Stage = StageHookOf(name);

@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'public',
  middleware: {
    method: 'POST',
    path: '/oauth/token',
    // Never cached, errors included (RFC 6749 §5.1, §5.2)
    responseHeaders: NO_STORE_HEADERS,
  },
})
export default class OauthTokenFlow extends FlowBase<typeof name> {
  // Assertions, tokens and client credentials never reach a log line
  private logger = redactingLogger(this.scope.logger.child('OauthTokenFlow'));

  @Stage('checkIpFilter')
  async checkIpFilter() {
    enforceIpFilter(this.scope, this.tryGetContext()?.metadata.clientIp);
  }

  @Stage('acquireQuota')
  async acquireQuota() {
    await enforceGlobalRateLimit(this.scope, this.tryGetContext());
  }

  @Stage('parseInput')
  async parseInput() {
    const { metadata } = this.scope;
    const { request } = this.rawInput;

    // Determine if we're using default (anonymous) auth or orchestrated. An
    // explicit `auth: { mode: 'public' }` is the default configuration written
    // out, so it redeems the anonymous code `/oauth/authorize` hands out too.
    const isDefaultAuthProvider = !metadata.auth || isPublicMode(metadata.auth);
    const isOrchestrated = !isDefaultAuthProvider;

    // #473 — tolerate hybrid Content-Type headers. The Express adapter now
    // routes hybrid headers (e.g. `application/json, application/x-www-form-
    // urlencoded`, sent by the MCP Inspector token refresh) to the right
    // parser, but as a defensive fallback we also re-parse the raw body here
    // when `request.body` arrived empty/missing (e.g. a host adapter that did
    // not parse it). This keeps clean single-type bodies working unchanged.
    const rawBody = { ...coerceTokenRequestBody(request) };

    const authorization = request.headers?.['authorization'] as string | undefined;
    const client = readTokenRequestClient(rawBody, authorization);
    const refusal = 'error' in client ? client : authorizationDetailsRefusal(rawBody['authorization_details']);
    if (refusal || 'error' in client) {
      const { error, error_description: errorDescription, reason = errorDescription } = refusal ?? {};
      this.logger.warn(`Token request refused: ${errorMessageForLog(reason)}`);
      this.state.set({ isDefaultAuthProvider, isOrchestrated, error, errorDescription });
      return;
    }
    // The client of an assertion or a Basic header goes into the body, where every grant reads it
    Object.assign(rawBody, client.parameters);
    let basicSecrets: string[] | undefined;
    if (client.basic) {
      const localAuth = this.scope.auth as Partial<LocalPrimaryAuth> | undefined;
      const { client_id: namedId } = client.parameters;
      const basicClient = await resolveBasicClient(
        client.basic,
        typeof namedId === 'string' ? namedId : undefined,
        async (clientId) => (await localAuth?.hasClient?.(clientId)) === true,
      );
      basicSecrets = [...basicClient.clientSecrets];
      Object.assign(rawBody, { client_id: basicClient.clientId, client_secret: basicSecrets[0] });
    }

    const parsed = tokenRequestSchema.safeParse(rawBody);
    if (parsed.success) {
      this.state.set({
        isDefaultAuthProvider,
        isOrchestrated,
        basicSecrets,
        body: parsed.data,
        grantType: parsed.data.grant_type,
      });
    } else {
      // Surface the actual zod issue (#473) instead of an opaque message so
      // misconfigured clients can see WHICH field failed. The issue path/
      // message contain no secrets (grant_type, client_id, redirect_uri, …).
      const issue = parsed.error.issues[0];
      const detail = issue ? `${issue.path.join('.') || '(body)'}: ${issue.message}` : 'could not parse request body';
      this.logger.warn(`Invalid token request body — ${errorMessageForLog(detail)}`);
      this.state.set({
        isDefaultAuthProvider,
        isOrchestrated,
        error: 'invalid_request',
        errorDescription: `Invalid request body (${detail})`,
      });
    }
  }

  @Stage('validateInput')
  async validateInput() {
    const { error, errorDescription = '', body } = this.state;
    if (error) {
      this.respondWithTokenError(error, errorDescription);
      return;
    }
    // Every `resource` must be this server (RFC 8707 §2); an assertion's grant profile checks its own
    if (!body || body.grant_type === JWT_BEARER_GRANT_TYPE) return;
    const own = this.canonicalResource();
    if (requestedResources(body.resource).every((resource) => namesResource(resource, own, resourceUriMatches))) return;
    this.logger.warn('Token request refused: its resource parameter names another server');
    this.respondWithTokenError('invalid_target', 'Resource parameter does not match server URI');
  }

  /**
   * A request with a `DPoP` header to a server with `auth.dpop` proves its key (RFC 9449 §5), and gets a token bound
   * to it. Without `auth.dpop` the header is ignored and the token is a bearer token.
   */
  @Stage('checkDpopProof')
  async checkDpopProof() {
    const { request } = this.rawInput;
    const proof = request.headers?.['dpop'];
    const localAuth = this.scope.auth as LocalPrimaryAuth | undefined;
    if (proof === undefined || !localAuth?.dpopOptions) return;
    if (typeof proof !== 'string' || proof.includes(',')) {
      this.respondWithTokenError('invalid_dpop_proof', 'Send exactly one DPoP proof');
      return;
    }
    const result = await localAuth.verifyTokenRequestProof(proof, dpopRequestUrl(request));
    if ('refusal' in result) {
      this.respondWithTokenError('invalid_dpop_proof', `The DPoP proof was refused: ${result.refusal}`);
      return;
    }
    this.state.set('dpopJkt', result.jkt);
  }

  @Stage('handleAuthorizationCodeGrant', {
    filter: ({ state }) => state.grantType === 'authorization_code',
  })
  async handleAuthorizationCodeGrant() {
    const { body, isDefaultAuthProvider } = this.state.required;

    if (body?.grant_type !== 'authorization_code') return;

    // For default auth provider with "anonymous" code, issue anonymous tokens —
    // but ONLY when the server permits anonymous access. With allowDefaultPublic:false
    // the magic `code=anonymous` would otherwise mint a token with no login/PKCE.
    const authOptions = this.scope.auth?.options;
    if (isDefaultAuthProvider && body.code === 'anonymous' && !!authOptions && allowsPublicAccess(authOptions)) {
      const localAuth = this.scope.auth as LocalPrimaryAuth;
      const accessToken = await localAuth.signAnonymousJwt({
        audience: this.canonicalResource(),
        issuer: localAuth.issuerFor(this.rawInput.request),
      });

      this.state.set('tokenResponse', {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: localAuth.anonymousTokenTtlSeconds(),
        refresh_token: randomUUID(),
      });
      return;
    }

    // Real authorization code exchange
    const localAuth = this.scope.auth as LocalPrimaryAuth;
    const result = await localAuth.exchangeCode(
      body.code,
      body.client_id,
      body.redirect_uri,
      body.code_verifier,
      this.presentedSecret(body),
      this.canonicalResource(),
      localAuth.issuerFor(this.rawInput.request),
      this.clientAssertion(body, localAuth),
      this.state.dpopJkt,
    );

    if ('error' in result) {
      this.logger.warn(`Code exchange failed: ${errorMessageForLog(result.error)}`);
      this.respond(
        httpRespond.json(
          {
            error: result.error,
            error_description: result.error_description,
          },
          { status: 400 },
        ),
      );
      return;
    }

    this.state.set('tokenResponse', {
      access_token: result.access_token,
      token_type: result.token_type,
      expires_in: result.expires_in,
      refresh_token: result.refresh_token,
      scope: result.scope,
    });
  }

  @Stage('handleRefreshTokenGrant', {
    filter: ({ state }) => state.grantType === 'refresh_token',
  })
  async handleRefreshTokenGrant() {
    const { body, isDefaultAuthProvider } = this.state.required;

    if (body?.grant_type !== 'refresh_token') return;

    // For default auth provider, issue new anonymous tokens — but ONLY when the
    // server permits anonymous access. Otherwise a `grant_type=refresh_token`
    // request (with ANY refresh_token value) would mint a fresh anonymous token,
    // bypassing login/PKCE the same way the anonymous grant did.
    if (isDefaultAuthProvider) {
      const authOptions = this.scope.auth?.options;
      if (!authOptions || !allowsPublicAccess(authOptions)) {
        this.respond(
          httpRespond.json(
            { error: 'invalid_grant', error_description: 'Refresh requires re-authentication on this server' },
            { status: 400 },
          ),
        );
        return;
      }
      const localAuth = this.scope.auth as LocalPrimaryAuth;
      const accessToken = await localAuth.signAnonymousJwt({
        audience: this.canonicalResource(),
        issuer: localAuth.issuerFor(this.rawInput.request),
      });

      this.state.set('tokenResponse', {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: localAuth.anonymousTokenTtlSeconds(),
        refresh_token: randomUUID(),
      });
      return;
    }

    // Real refresh token exchange
    const localAuth = this.scope.auth as LocalPrimaryAuth;
    const result = await localAuth.refreshAccessToken(
      body.refresh_token,
      body.client_id,
      this.presentedSecret(body),
      this.canonicalResource(),
      localAuth.issuerFor(this.rawInput.request),
      this.clientAssertion(body, localAuth),
      this.state.dpopJkt,
    );

    if ('error' in result) {
      this.logger.warn(`Refresh token failed: ${errorMessageForLog(result.error)}`);
      this.respond(
        httpRespond.json(
          {
            error: result.error,
            error_description: result.error_description,
          },
          { status: 400 },
        ),
      );
      return;
    }

    this.state.set('tokenResponse', {
      access_token: result.access_token,
      token_type: result.token_type,
      expires_in: result.expires_in,
      refresh_token: result.refresh_token,
      scope: result.scope,
    });
  }

  @Stage('handleAnonymousGrant', {
    filter: ({ state }) => state.grantType === 'anonymous',
  })
  async handleAnonymousGrant() {
    const { body } = this.state.required;

    // SECURITY: only mint anonymous tokens when the server actually permits
    // public/anonymous access (public mode, transparent+allowAnonymous, or
    // local/remote with allowDefaultPublic). Without this gate the public
    // `/oauth/token` endpoint hands out valid access tokens for
    // `grant_type=anonymous` even when `allowDefaultPublic:false` — a full
    // bypass of the login + PKCE flow. Reject otherwise.
    const authOptions = this.scope.auth?.options;
    if (!authOptions || !allowsPublicAccess(authOptions)) {
      this.respond(
        httpRespond.json(
          {
            error: 'unsupported_grant_type',
            error_description: 'Anonymous access is not enabled on this server',
          },
          { status: 400 },
        ),
      );
      return;
    }

    const localAuth = this.scope.auth as LocalPrimaryAuth;
    const [resource] = body?.grant_type === 'anonymous' ? requestedResources(body.resource) : [];
    const accessToken = await localAuth.signAnonymousJwt({
      audience: typeof resource === 'string' ? resource : this.canonicalResource(),
      issuer: localAuth.issuerFor(this.rawInput.request),
    });

    this.state.set('tokenResponse', {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: localAuth.anonymousTokenTtlSeconds(),
      refresh_token: randomUUID(),
    });
  }

  @Stage('handleClientCredentialsGrant', {
    filter: ({ state }) => state.grantType === 'client_credentials',
  })
  async handleClientCredentialsGrant() {
    const { body } = this.state.required;
    if (body?.grant_type !== 'client_credentials') return;

    const localAuth = this.scope.auth as LocalPrimaryAuth | undefined;
    if (!localAuth?.isClientCredentialsEnabled?.()) {
      this.respondWithTokenError(
        'unsupported_grant_type',
        'The client_credentials grant is not enabled on this server',
      );
      return;
    }
    const result = await localAuth.issueClientCredentialsToken({
      appsForScopes: (scopes) => appsForScopes(this.scope, scopes),
      clientId: body.client_id,
      clientSecret: this.presentedSecret(body),
      clientAssertion: this.clientAssertion(body, localAuth),
      requestedScopes: body.scope ? body.scope.split(' ').filter(Boolean) : [],
      audience: this.canonicalResource(),
      issuer: localAuth.issuerFor(this.rawInput.request),
      dpopJkt: this.state.dpopJkt,
    });
    if ('error' in result) {
      this.respondWithTokenError(result.error, result.error_description);
      return;
    }
    this.state.set('tokenResponse', result);
  }

  @Stage('handleJwtBearerGrant', {
    filter: ({ state }) => state.grantType === JWT_BEARER_GRANT_TYPE,
  })
  async handleJwtBearerGrant() {
    const { body } = this.state.required;
    if (body?.grant_type !== JWT_BEARER_GRANT_TYPE) return;

    const localAuth = this.scope.auth as LocalPrimaryAuth | undefined;
    if (!localAuth?.assertionGrantsOptions) {
      this.respondWithTokenError('unsupported_grant_type', 'This server does not accept identity assertions');
      return;
    }
    // The assertion's typ alone chooses the profile, before any client check, entry lookup or key fetch
    const checked = await checkAssertionHeader(body.assertion);
    if ('refusal' in checked) {
      this.respondWithTokenError('invalid_grant', assertionHeaderRefusalDescription(checked.refusal));
      return;
    }
    switch (checked.header.profile) {
      case 'id-jag':
        // Refused before client authentication, so a client's proof is not spent on a grant nothing redeems
        if (!localAuth.hasIdJagEntries()) {
          this.respondWithTokenError('invalid_grant', ID_JAG_NOT_REDEEMED_DESCRIPTION);
          return;
        }
        // Counted per address only with `resolveIssuer`, and then for configured issuers too, whose name is not read yet
        if (localAuth.assertionGrantsOptions.resolveIssuer && !(await this.withinJwtBearerRate(localAuth))) return;
        await this.redeemIdJag(body, localAuth);
        return;
      case 'wag':
        if (!(await this.withinJwtBearerRate(localAuth))) return;
        await this.redeemWag(body, localAuth);
        return;
    }
  }

  /** Count the request against the per-IP jwt-bearer limit; false once it answered 429 or 503. */
  private async withinJwtBearerRate(localAuth: LocalPrimaryAuth): Promise<boolean> {
    let result: Awaited<ReturnType<LocalPrimaryAuth['checkJwtBearerRate']>>;
    try {
      result = await localAuth.checkJwtBearerRate(this.tryGetContext()?.metadata.clientIp);
    } catch (error) {
      if (!(error instanceof GuardStorageUnavailableError)) throw error;
      this.logger.error('The jwt-bearer rate limit store cannot be reached');
      this.respondWithWagError(wagErrorResponse('replay_store_failed'));
      return false;
    }
    if (!result || result.allowed) return true;
    const retryAfterSeconds = Math.max(1, Math.ceil((result.retryAfterMs ?? 60_000) / 1000));
    this.respondWithWagError(wagErrorResponse('rate_limited', { retryAfterSeconds }));
    return false;
  }

  /**
   * Redeem a WAG (draft-carleton-workload-authz-grant-02): a bare `client_id` is ignored, client credentials that are
   * present must authenticate (they never bind the token), and `resource` must name this server's canonical resource.
   */
  private async redeemWag(body: z.infer<typeof jwtBearerGrant>, localAuth: LocalPrimaryAuth): Promise<void> {
    const grants = localAuth.assertionGrantsOptions;
    const refuse = (reason: WagEndpointRefusal) =>
      this.respondWithWagError(
        wagErrorResponse(reason, { errorUri: grants?.errorUri, genericErrors: grants?.genericErrors }),
      );
    if (!localAuth.hasWagEntries()) {
      this.logger.warn('A workload authorization grant reached a server with no wag entry');
      refuse('untrusted_issuer');
      return;
    }
    if (!(await this.wagClientCredentialsHold(body, localAuth))) return;
    if (localAuth.dpopOptions?.required === true && this.state.dpopJkt === undefined) {
      refuse('proof_required');
      return;
    }
    const issuer = localAuth.assertionGrantAudienceFor(this.rawInput.request);
    if (issuer === undefined) {
      refuse('unknown_host');
      return;
    }
    const audience = localAuth.assertionGrantResource(this.rawInput.request);
    const resource = wagResourceOf(body.resource, audience, resourceUriMatches);
    if ('refusal' in resource) {
      refuse(resource.refusal);
      return;
    }
    const result = await localAuth.redeemWag({
      assertion: body.assertion,
      scope: body.scope,
      resource: resource.value,
      audience,
      issuer,
      dpopJkt: this.state.dpopJkt,
    });
    if ('refusal' in result) {
      this.respondWithWagError(result.refusal);
      return;
    }
    this.state.set('tokenResponse', result.token);
  }

  /** Client credentials sent with a WAG must authenticate a registered client; false once it answered. */
  private async wagClientCredentialsHold(
    body: z.infer<typeof jwtBearerGrant>,
    localAuth: LocalPrimaryAuth,
  ): Promise<boolean> {
    const credentials = wagClientCredentials({
      clientSecret: body.client_secret,
      clientAssertion: body.client_assertion,
    });
    if (credentials === 'none') return true;
    const authenticated = await localAuth.authenticatesWagClient({
      clientId: body.client_id,
      clientSecret: this.presentedSecret(body),
      clientAssertion: this.clientAssertion(body, localAuth),
    });
    if (authenticated) return true;
    this.logger.warn('Client authentication failed at token endpoint (jwt-bearer, workload grant)');
    this.respondWithWagError(wagErrorResponse('invalid_client'));
    return false;
  }

  /** A WAG refusal: its status and OAuth body, `Retry-After` on a 429 or 503, and a `Basic` challenge on a 401. */
  private respondWithWagError(response: WagErrorResponse): void {
    const usedBasic = /^Basic\s/i.test(String(this.rawInput.request.headers?.['authorization'] ?? ''));
    const headers: Record<string, string> = {};
    if (response.retryAfterSeconds !== undefined) headers['Retry-After'] = String(response.retryAfterSeconds);
    if (response.status === 401 && usedBasic) headers['WWW-Authenticate'] = 'Basic realm="oauth"';
    this.respond(httpRespond.json({ ...response.body }, { status: response.status, headers }));
  }

  /** Redeem an ID-JAG for the client that `client_id` names; see `IdJagRedeemer` for the order of the checks. */
  private async redeemIdJag(body: z.infer<typeof jwtBearerGrant>, localAuth: LocalPrimaryAuth): Promise<void> {
    const clientId = body.client_id;
    if (clientId === undefined) {
      this.respondWithTokenError('invalid_request', 'client_id is required');
      return;
    }
    const issuer = localAuth.assertionGrantAudienceFor(this.rawInput.request);
    if (issuer === undefined) {
      this.respondWithTokenError('invalid_grant', "The request's Host is not an address of this server");
      return;
    }
    // The token's audience is this resource on the pinned issuer's origin, never one taken from another request Host
    const audience = localAuth.assertionGrantResource(this.rawInput.request);
    const result = await localAuth.redeemIdJag({
      clientId,
      clientSecret: this.presentedSecret(body),
      clientAssertion: this.clientAssertion(body, localAuth),
      assertion: body.assertion,
      requestedScopes: body.scope ? body.scope.split(' ').filter(Boolean) : [],
      resource: body.resource,
      audience,
      issuer,
      isThisResource: (resource) => namesResource(resource, audience, resourceUriMatches),
      dpopJkt: this.state.dpopJkt,
    });
    if ('error' in result) {
      this.respondWithTokenError(result.error, result.error_description);
      return;
    }
    this.state.set('tokenResponse', result);
  }

  /**
   * An OAuth error response (RFC 6749 §5.2): 401 for `invalid_client`, with a `Basic` challenge when the client
   * authenticated with the Authorization header, 400 otherwise.
   */
  private respondWithTokenError(error: string, errorDescription: string): void {
    const usedBasic = /^Basic\s/i.test(String(this.rawInput.request.headers?.['authorization'] ?? ''));
    const unauthorized = error === 'invalid_client';
    this.respond(
      httpRespond.json(
        { error, error_description: errorDescription },
        {
          status: unauthorized ? 401 : 400,
          ...(unauthorized && usedBasic ? { headers: { 'WWW-Authenticate': 'Basic realm="oauth"' } } : {}),
        },
      ),
    );
  }

  @Stage('buildTokenResponse')
  async buildTokenResponse() {
    const { tokenResponse } = this.state;

    if (!tokenResponse) {
      this.respond(
        httpRespond.json(
          {
            error: 'server_error',
            error_description: 'Failed to generate tokens',
          },
          { status: 500 },
        ),
      );
      return;
    }

    this.logger.info('Token response generated successfully');
    this.respond(httpRespond.json(tokenResponse));
  }

  @Stage('validateOutput')
  async validateOutput() {
    // Schema handles output validation
  }

  /**
   * This server's protected-resource URI (RFC 8707), the audience of the tokens
   * it issues when the grant named none (#269).
   */
  private canonicalResource(): string {
    return computeResource(this.rawInput.request, this.scope.entryPath, this.scope.routeBase);
  }

  /** The secret the request presents, in both readings of a Basic header (RFC 6749 §2.3.1). */
  private presentedSecret(body: { client_secret?: string }): PresentedClientSecret | undefined {
    return this.state.basicSecrets ?? body.client_secret;
  }

  /**
   * The request's client assertion, and the issuer its `aud` must be (RFC 10070 §4): the one the authorization server
   * metadata publishes for this request, or beside it the token endpoint published there, for a client that may name it
   * (`auth.clientAssertions`). A Host naming another server never sets either.
   *
   * While nothing configures this server's address, its issuer follows the Host the client names, so an assertion a
   * client signed for another server would match under that server's Host: such a server accepts no assertion, apart
   * from one for a loopback address (local development). A server whose only address is `expectedAudience` takes an
   * assertion for its issuer on an origin `expectedAudience` lists, whatever the Host.
   */
  private clientAssertion(
    body: { client_assertion_type?: string; client_assertion?: string },
    localAuth: LocalPrimaryAuth,
  ): ClientAssertionInput {
    const { request } = this.rawInput;
    const tokenPath = `${oauthBasePath(this.scope)}/oauth/token`;
    const expected = clientAssertionAudiences(localAuth.clientAssertionAddress(request), {
      tokenPath,
      requestEndpoint: `${getRequestBaseUrl(request)}${tokenPath}`,
    });
    if (!expected.audiences.length && body.client_assertion !== undefined) {
      this.logger.warn(
        'client assertion refused: no configured address names the audience an assertion must name, so it would ' +
          'follow the Host of the request. Set FRONTMCP_PUBLIC_URL, auth.local.issuer, auth.expectedAudience (a URL) ' +
          'or security.dnsRebindingProtection.allowedHosts.',
      );
    }
    return { type: body.client_assertion_type, assertion: body.client_assertion, ...expected };
  }
}

export { OauthTokenFlow };
