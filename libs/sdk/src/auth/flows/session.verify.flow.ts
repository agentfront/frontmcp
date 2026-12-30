// auth/flows/session.verify.flow.ts
import {
  authorizationSchema,
  computeResource,
  Flow,
  FlowBase,
  getRequestBaseUrl,
  httpRequestInputSchema,
  isOrchestratedMode,
  isPublicMode,
  isStaticMode,
  isTransparentMode,
  normalizeEntryPrefix,
  normalizeScopeBase,
  sessionIdSchema,
  StageHookOf,
  userClaimSchema,
  type FlowPlan,
  type FlowRunOptions,
  type PublicAuthOptions,
  type StaticAuthOptions,
  type TransparentAuthOptions,
} from '../../common';

import 'reflect-metadata';

import {
  anonymousCallerClaims,
  buildInsufficientScopeHeader,
  buildInvalidTokenHeader,
  buildUnauthorizedHeader,
  decodeJwtPayloadSafe,
  deriveTypedUser,
  extractBearerToken,
  isAnonymousSubject,
  isJwt,
  JwksService,
  tokenTenantOf,
  UNLISTED_TENANT_MESSAGE,
  validateAudience,
  type AuthPrincipal,
  type PrincipalResolver,
  type ProviderVerifyRef,
  type TokenTenantOptions,
  type VerifyResult,
} from '@frontmcp/auth';
import {
  detectPrincipal,
  detectPrincipalForMode,
  encryptJson,
  isAuthPrincipal,
  resolvePrincipal,
  scopesFromClaims,
} from '@frontmcp/auth/schemas';
import { internalZ as z } from '@frontmcp/lazy-zod';
import { getMachineId, randomUUID, sha256, sha256Hex, timingSafeEqual } from '@frontmcp/utils';

import { detectPlatformFromUserAgent } from '../../notification/notification.service';
import { detectSkillsOnlyMode } from '../../skill/skill-mode.utils';
import { transparentPrincipalIssuer } from '../caller-identity';
import { type LocalPrimaryAuth } from '../instances/instance.local-primary-auth';
import { withSignInIssuer } from '../session-scope-identity';
import { decryptPublicSession, parseSessionHeader } from '../session/utils/session-id.utils';
import { transparentTokenAudiences } from '../transparent-audience';

const inputSchema = httpRequestInputSchema.extend({
  /**
   * The request is served without a session (MCP 2026-07-28, or no secret for one): an anonymous or static-key caller is
   * identified for this request only, and no session is minted for it (#629). Minting one needs
   * `MCP_SESSION_SECRET`, for a session id the client would never present.
   */
  sessionless: z.boolean().optional(),
});

const stateSchema = z.object({
  baseUrl: z.string().min(1),
  authorizationHeader: z.string().optional(),
  token: z.string().optional(),
  sessionIdHeader: z.string().optional(), // 'mcp-session-id'
  sessionProtocol: z.string().optional(), // 'sse/http/streamable-http'
  userAgent: z.string().optional(), // User-Agent header for platform detection
  prmMetadataPath: z.string().optional(),
  prmMetadataHeader: z.string().optional(),
  prmUrl: z.string().optional(), // Full PRM URL for header builder functions
  jwtPayload: z.object({}).passthrough().optional(),
  user: userClaimSchema.optional(),
  session: sessionIdSchema.optional(),
  principalIssuer: z.string().optional(),
  // Who the verified token speaks for, as the claims name it or the auth options' `principal` resolver decides
  principal: z.custom<AuthPrincipal>(isAuthPrincipal).optional(),
  // The caller's tenant, as the auth options' `tenant` reads it from the verified token (#1630)
  tenant: z.string().optional(),
});

const UnauthorizedSchema = z
  .object({
    kind: z.literal('unauthorized'),
    prmMetadataHeader: z.string().describe('Path to protected resource metadata'),
  })
  .describe("401 Unauthorized with 'WWW-Authenticate' header for requesting authentication");

const AuthorizedSchema = z
  .object({
    kind: z.literal('authorized'),
    authorization: authorizationSchema.describe('Session information if session id is present'),
  })
  .describe('Authorized session information');

const ForbiddenSchema = z
  .object({
    kind: z.literal('forbidden'),
    prmMetadataHeader: z.string().describe('WWW-Authenticate header with insufficient_scope error'),
  })
  .describe('403 Forbidden — token valid but insufficient scope');

export const sessionVerifyOutputSchema = z.union([UnauthorizedSchema, AuthorizedSchema, ForbiddenSchema]);

const plan = {
  pre: [
    'parseInput',
    'handleStaticToken',
    'handlePublicMode',
    'handleAnonymousFallback',
    'requireAuthorizationHeader',
    'verifyIfJwt',
  ],
  execute: ['deriveUser', 'parseSessionHeader', 'buildAuthorizedOutput'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'session:verify': FlowRunOptions<
      SessionVerifyFlow,
      typeof plan,
      typeof inputSchema,
      typeof sessionVerifyOutputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'session:verify' as const;
const Stage = StageHookOf(name);

/**
 * Compare two secrets without leaking their contents or lengths by timing.
 *
 * `timingSafeEqual` requires equal-length inputs (and throws otherwise, which
 * would itself be a length oracle), so both sides are hashed to a fixed 32
 * bytes first. An attacker cannot steer a digest without inverting SHA-256.
 */
function constantTimeEquals(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  return timingSafeEqual(sha256(encoder.encode(a)), sha256(encoder.encode(b)));
}

/**
 * Strip anything that cannot appear inside a quoted header parameter: the quote
 * itself, CR/LF, and every other control character. The realm comes from the
 * server's own config rather than a request, but a response header is not the
 * place to trust that.
 */
function quoteHeaderParam(value: string): string {
  return value.replace(/[^\x20-\x21\x23-\x7e]/g, '');
}

/**
 * RFC 7235 challenge for static mode; no PRM URL, since there is no OAuth AS.
 *
 * The challenge advertises the scheme the server actually accepts — hardcoding
 * `Bearer` would point a client at a mechanism a server configured with
 * `scheme: 'ApiKey'` rejects. A bare-token configuration (`scheme: ''`, e.g. an
 * `x-api-key` header) has no HTTP auth scheme at all, and RFC 7235 has no way to
 * express one, so no challenge is sent; the 401 stands on its own.
 */
function buildStaticChallenge(options: StaticAuthOptions, description?: string): string {
  const scheme = options.scheme.trim();
  if (!scheme) return '';

  const parts = [`${quoteHeaderParam(scheme)} realm="${quoteHeaderParam(options.realm)}"`];
  if (description) {
    parts.push('error="invalid_token"', `error_description="${quoteHeaderParam(description)}"`);
  }
  return parts.join(', ');
}

let foreignTokenRefusalNoted = false;

/** Say once per process that public mode refused a JWT it does not verify, and how to serve it anonymously. */
function noteForeignTokenRefused(logger: { warn(message: string): void }): void {
  if (foreignTokenRefusalNoted) return;
  foreignTokenRefusalNoted = true;
  logger.warn(
    'A public-mode request carried a JWT this server does not verify and was answered 401. Set ' +
      "auth.foreignTokens to 'anonymous' to serve such a request as an anonymous caller, as one without a " +
      "token is; 2.0 makes 'anonymous' the default.",
  );
}

let endedSessionReopenNoted = false;

/** Say once per process that public mode opened an ended session id again, and how to refuse that. */
function noteEndedSessionReopened(logger: { warn(message: string): void }): void {
  if (endedSessionReopenNoted) return;
  endedSessionReopenNoted = true;
  logger.warn(
    'A public-mode initialize presented a session id whose session was ended (DELETE) and opened it again. ' +
      'A public session id is bound to no caller, so whoever holds an ended id can open it this way. Set ' +
      'auth.reopenEndedSessions to false to give such an initialize a new session instead; 2.0 makes false the default.',
  );
}

/** Public mode's `sessionTtl` when the options were not parsed with its default. */
const DEFAULT_PUBLIC_SESSION_TTL_SECONDS = 3600;

/** When a public-mode anonymous session's id stops resuming it (its `iat` plus `sessionTtl`), in epoch milliseconds. */
export function publicSessionExpiresAt(
  authOptions: Parameters<typeof isPublicMode>[0] | undefined,
  payload: { iat?: unknown; isPublic?: unknown } | undefined,
): number | undefined {
  if (!authOptions || !isPublicMode(authOptions) || payload?.isPublic !== true) return undefined;
  if (typeof payload.iat !== 'number') return undefined;
  return (payload.iat + (authOptions.sessionTtl ?? DEFAULT_PUBLIC_SESSION_TTL_SECONDS)) * 1000;
}

/** Auth mode for session payload - distinguishes between anonymous session types */
type AuthMode = 'public' | 'transparent-anon' | 'static';

/** Options for creating an anonymous session */
interface AnonymousSessionOptions {
  /** Auth mode: 'public' for public mode, 'transparent-anon' for transparent anonymous */
  authMode: AuthMode;
  /** Issuer identifier for the user claim */
  issuer: string;
  /** Optional scopes for the anonymous user */
  scopes?: string[];
  /**
   * Explicit `sub` for the session. Static mode uses it to identify which
   * configured token was presented; the anonymous modes leave it unset and get
   * a fresh `anon:<uuid>`.
   */
  subject?: string;
  /** Existing session ID header from client (if present) */
  sessionIdHeader?: string;
  /** How long a session id may resume its session after it was minted, in seconds (public mode's `sessionTtl`). */
  sessionTtlSeconds?: number;
  /**
   * Public mode's `reopenEndedSessions`: whether an `initialize` that presents the id of a session ended on
   * this instance opens that session again. Unset reopens it and warns once.
   */
  reopenEndedSessions?: boolean;
}

@Flow({
  name,
  plan,
  inputSchema,
  outputSchema: sessionVerifyOutputSchema,
  access: 'public',
})
export default class SessionVerifyFlow extends FlowBase<typeof name> {
  logger = this.scopeLogger.child('SessionVerifyFlow');

  /** A signed-in caller carries the issuer of the scope's sign-in, on a server with several. */
  override respond(output: Parameters<FlowBase<typeof name>['respond']>[0]) {
    if (output.kind !== 'authorized') return super.respond(output);
    return super.respond({ ...output, authorization: withSignInIssuer(this.scope, output.authorization) });
  }

  private maskSub(sub: string | undefined): string {
    if (!sub) return '***';
    if (sub.length <= 10) return '***' + sub.slice(-4);
    return sub.slice(0, 6) + '***' + sub.slice(-4);
  }

  /**
   * Create an anonymous session with consistent structure for both public and transparent-anon modes.
   * Encapsulates the shared logic for session creation, payload encryption, and user derivation.
   */
  private createAnonymousSession(options: AnonymousSessionOptions): void {
    const { authMode, subject, sessionIdHeader, sessionTtlSeconds } = options;
    this.logger.verbose('createAnonymousSession', { authMode, hasExistingSession: !!sessionIdHeader });
    const sessionPrincipal = (user: Record<string, unknown>): AuthPrincipal => detectPrincipalForMode(user, authMode);

    // A sessionless request has no session to resume or to start: the caller is
    // identified for this request only, and nothing is encrypted for it (#629).
    if (this.rawInput.sessionless) {
      const user = anonymousCallerClaims(options, randomUUID());
      this.respond({
        kind: 'authorized',
        authorization: { token: '', user, principal: sessionPrincipal(user) },
      });
      return;
    }

    const machineId = getMachineId();

    // `authSig` is documented as "the signature of the token used to create the
    // session", so bind it to the caller, not just the mode. With several static
    // tokens configured, a mode-only check let a caller holding token B present a
    // session id minted for token A: the token check passes on its own merits, but
    // the resumed session id resolves A's live transport, so B would receive A's
    // notifications and elicitations. `subject` is already a non-reversible digest
    // prefix of the matching token, so composing it in costs nothing and keeps the
    // secret out of the payload.
    const authSignature = subject ? `${authMode}:${subject}` : authMode;

    // If the client sent a session id, ONLY honor it when it decrypts to a
    // payload this deployment minted (valid AES-256-GCM tag under
    // MCP_SESSION_SECRET). All anonymous sessions share `token: ''`, so the
    // transport registry separates them by session id alone — echoing an
    // arbitrary client-supplied id back verbatim let an attacker fixate a chosen
    // id or, by presenting a victim's leaked id, resolve the victim's live
    // transport (notifications/elicitations). An unrecognized / forged id is
    // IGNORED and a fresh server-minted id is issued below, so the client cannot
    // choose its own anonymous identity; the transport flows then answer the
    // unverified id with 404 rather than looking it up.
    //
    // The payload's `nodeId` is deliberately NOT compared with this instance:
    // an id minted by a peer with the same secret, or before a restart, is still
    // this deployment's. Which instance serves it is the transport registry's
    // decision — it relays over the bus or recreates the transport from the
    // stored session (taking it over in HA mode), keyed on the STORED session's
    // `nodeId`.
    //
    // The exception is `initialize`: it builds a transport here for the id it presents, so an id a
    // peer owns would leave two live transports for one session (notifications and session state
    // split between them). It gets a fresh id instead, as it did before.
    if (sessionIdHeader) {
      const body = this.rawInput.request.body;
      const isInitialize =
        typeof body === 'object' && body !== null && 'method' in body && body.method === 'initialize';
      const decrypted = decryptPublicSession(sessionIdHeader, authSignature);
      const outlived =
        !!decrypted && sessionTtlSeconds !== undefined && decrypted.iat + sessionTtlSeconds <= Date.now() / 1000;
      // An `initialize` that presents the id of a session ended here opens it again (#474), unless public
      // mode's `reopenEndedSessions` is false: then it gets a new session, and the ended id stays refused.
      const endedHere = !!decrypted && isInitialize && !!this.scope.notifications?.isSessionTerminated(sessionIdHeader);
      const refuseEnded = endedHere && authMode === 'public' && options.reopenEndedSessions === false;
      const existingPayload =
        outlived || refuseEnded || (decrypted && isInitialize && decrypted.nodeId !== machineId)
          ? undefined
          : decrypted;
      if (existingPayload && endedHere && authMode === 'public' && options.reopenEndedSessions === undefined) {
        noteEndedSessionReopened(this.logger);
      }
      // `decryptPublicSession` already rejects any payload not signed with this
      // exact signature, so a session issued for one mode — or, in static mode,
      // for a DIFFERENT token — never reaches here.
      if (existingPayload) {
        // Derive the anonymous `sub` from the session's unique `uuid` (not its
        // one-second `iat`, which collided for sessions minted in the same
        // second and shared a `sub`-keyed partition, e.g. the rate limiter).
        const anonId = existingPayload.uuid ?? `${existingPayload.iat * 1000}`;
        const user = anonymousCallerClaims(options, anonId);
        this.respond({
          kind: 'authorized',
          authorization: {
            token: '',
            user,
            principal: sessionPrincipal(user),
            session: { id: sessionIdHeader, payload: existingPayload },
          },
        });
        return;
      }
      // Fall through: mint a fresh, server-controlled anonymous session and
      // ignore the untrusted client-supplied id.
      this.logger.verbose('createAnonymousSession: ignoring unrecognized client session id; minting a fresh one');
    }

    // Create new anonymous session
    const now = Date.now();
    // One uuid for the payload and the claims: a resumed session derives its `sub` from
    // `payload.uuid`, so the first request and the rest of the session share one identity.
    const uuid = randomUUID();
    const user = anonymousCallerClaims(options, uuid);

    // Detect platform from User-Agent header for UI rendering support
    const platformDetectionConfig = this.scope.metadata.transport?.platformDetection;
    const platformType = detectPlatformFromUserAgent(this.state.userAgent, platformDetectionConfig);

    // Create session payload with explicit authMode to distinguish session types
    // - authMode: 'public' for public mode, 'transparent-anon' for transparent anonymous
    // - isPublic: true only for 'public' mode, false for 'transparent-anon'
    const payload = {
      uuid,
      nodeId: machineId,
      authSig: authSignature,
      iat: Math.floor(now / 1000),
      isPublic: authMode === 'public',
      authMode,
      ...(platformType !== 'unknown' && { platformType }),
      ...(detectSkillsOnlyMode(this.rawInput.request.query) && { skillsOnlyMode: true }),
    };

    const sessionId = encryptJson(payload);

    this.respond({
      kind: 'authorized',
      authorization: {
        token: '',
        user,
        principal: sessionPrincipal(user),
        session: { id: sessionId, payload },
      },
    });
  }

  @Stage('parseInput')
  async parseInput() {
    const { request } = this.rawInput;
    const entryPath = normalizeEntryPrefix(this.scope.entryPath);
    const routeBase = normalizeScopeBase(this.scope.routeBase);
    const baseUrl = getRequestBaseUrl(request, entryPath);

    const authorizationHeader = (request.headers?.['authorization'] as string | undefined) ?? undefined;
    const httpTransportHeader = request.headers?.['http-transport'] as string | undefined;
    const sessionIdRawHeader = request.headers?.['mcp-session-id'] as string | undefined;
    const sessionIdQuery = request.query['sessionId'] as string | undefined;

    const sessionIdHeader = sessionIdRawHeader ?? sessionIdQuery ?? undefined;
    // Use sessionIdRawHeader (not sessionIdHeader) to distinguish header vs query param
    // sessionIdHeader is the merged value, but we need to know the source for protocol selection
    const sessionProtocol = httpTransportHeader
      ? 'http'
      : sessionIdRawHeader
        ? 'streamable-http'
        : sessionIdQuery
          ? 'sse'
          : undefined;

    const token = extractBearerToken(authorizationHeader);
    const userAgent = (request.headers?.['user-agent'] as string | undefined) ?? undefined;

    const prmMetadataPath = `/.well-known/oauth-protected-resource${entryPath}${routeBase}`;
    // `prmMetadataPath` already carries `entryPath`, so the PRM URL is built from
    // the ORIGIN (not `baseUrl`, which is origin+entryPath and is kept for token
    // audience verification). Using `baseUrl` here double-counted `entryPath`
    // (e.g. `/mcp/.well-known/oauth-protected-resource/mcp`), so the
    // `WWW-Authenticate` `resource_metadata` URL 404'd for any non-root entryPath.
    const prmUrl = `${getRequestBaseUrl(request)}${prmMetadataPath}`;
    const prmMetadataHeader = buildUnauthorizedHeader(prmUrl);

    this.logger.verbose('parseInput', {
      hasAuthHeader: !!authorizationHeader,
      hasToken: !!token,
      sessionProtocol,
      hasSessionId: !!sessionIdHeader,
    });

    this.state.set({
      baseUrl,
      authorizationHeader,
      token,
      sessionIdHeader,
      sessionProtocol,
      userAgent,
      prmMetadataPath,
      prmMetadataHeader,
      prmUrl,
    });
  }

  /**
   * Static mode — accept a fixed shared secret and nothing else (#544).
   *
   * ChatGPT's "Access token / API key" connector option, and every other
   * non-OAuth MCP host, attaches a constant `Authorization: Bearer <token>`.
   * There is no issuer, no JWKS and no `aud` to verify against, so this stage
   * compares the presented credential against the configured ones and is the
   * whole of authentication for the mode — nothing downstream re-checks it.
   *
   * The comparison runs over SHA-256 digests so that neither the secret's value
   * nor its length is observable through timing.
   */
  @Stage('handleStaticToken', {
    filter: ({ scope }) => {
      const authOptions = scope.auth?.options;
      return !!authOptions && isStaticMode(authOptions);
    },
  })
  async handleStaticToken() {
    const authOptions = this.scope.auth?.options;
    // Defense in depth: the stage filter already restricts this to static mode,
    // but an auth stage should not depend on the scheduler to stay in its lane.
    if (!authOptions || !isStaticMode(authOptions)) return;

    const options = authOptions;
    const presented = this.readStaticCredential(options);

    if (!presented) {
      this.logger.warn('handleStaticToken: no credential presented, returning 401');
      this.respond({
        kind: 'unauthorized',
        prmMetadataHeader: buildStaticChallenge(options),
      });
      return;
    }

    // Reduce rather than `find`: every configured token is compared on every
    // request, so the work done does not depend on which one matched.
    const matched = options.tokens.reduce<string | undefined>(
      (found, candidate) => (constantTimeEquals(candidate, presented) ? candidate : found),
      undefined,
    );
    if (!matched) {
      this.logger.warn('handleStaticToken: credential did not match, returning 401');
      this.respond({
        kind: 'unauthorized',
        prmMetadataHeader: buildStaticChallenge(options, 'The access token is invalid'),
      });
      return;
    }

    // Identify the caller by a non-reversible digest prefix of the token that
    // matched, so audit logs and per-subject partitions (rate limits, sessions)
    // can tell configured tokens apart without the secret appearing anywhere.
    this.logger.verbose('handleStaticToken: credential accepted');
    this.createAnonymousSession({
      authMode: 'static',
      issuer: 'static',
      scopes: options.scopes,
      subject: `static:${sha256Hex(matched).slice(0, 12)}`,
      sessionIdHeader: this.state.sessionIdHeader,
    });
  }

  /**
   * Pull the credential out of the configured header, stripping the scheme
   * prefix when one is configured (case-insensitively, per RFC 7235).
   */
  private readStaticCredential(options: StaticAuthOptions): string | undefined {
    const headers = this.rawInput.request.headers ?? {};
    const raw = headers[options.header.toLowerCase()];
    const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
    if (!value) return undefined;

    const { scheme } = options;
    if (!scheme) return value;

    // Compare the prefix case-insensitively but slice by the CONFIGURED length,
    // so a scheme whose lowercase form differs in length cannot desync the cut.
    if (value.slice(0, scheme.length).toLowerCase() !== scheme.toLowerCase()) return undefined;
    if (value[scheme.length] !== ' ') return undefined;
    return value.slice(scheme.length + 1).trim() || undefined;
  }

  /**
   * Handle public mode - allow anonymous access without requiring authorization
   * In public mode, we create an anonymous authorization with a stateful session
   * but NO token. This allows public docs/CI to work without Authorization header.
   *
   * CRITICAL: When client sends mcp-session-id header, we MUST use that exact ID
   * for transport registry lookup. Creating a new session ID would cause mismatch.
   */
  @Stage('handlePublicMode')
  async handlePublicMode() {
    const authOptions = this.scope.auth?.options;

    // Skip if not public mode or if authorization header is present (authenticated public)
    if (!authOptions || !isPublicMode(authOptions)) {
      return;
    }

    // A JWT in public mode is still verified — it may be a gateway token this
    // instance minted, and honoring it upgrades the request to that identity.
    if (this.state.token && isJwt(this.state.token)) {
      return;
    }

    // Issue #544: a NON-JWT bearer used to fall through to `verifyIfJwt`, which
    // 401s anything that doesn't parse as a JWT. In public mode there is no
    // issuer, no JWKS and no audience, so there is nothing such a token could be
    // verified against — and the result was that a request WITH a credential
    // fared worse than the same request with none. Ignore it and serve the
    // request anonymously, which also lets a `@Will('checkAuthorization')` hook
    // implement its own shared-secret check without having to strip the header
    // before the built-in verifier sees it.
    if (this.state.token) {
      this.logger.verbose(
        'handlePublicMode: ignoring non-JWT bearer token (public mode has nothing to verify it against)',
      );
    }

    this.logger.verbose('handlePublicMode: allowing anonymous access (public mode)');
    this.servePublicAnonymously(authOptions);
  }

  /** Serve the request as public mode's anonymous caller, as a request without a token is served. */
  private servePublicAnonymously(authOptions: PublicAuthOptions): void {
    this.createAnonymousSession({
      authMode: 'public',
      issuer: 'public',
      scopes: authOptions.anonymousScopes ?? ['anonymous'],
      sessionIdHeader: this.state.sessionIdHeader,
      sessionTtlSeconds: authOptions.sessionTtl ?? DEFAULT_PUBLIC_SESSION_TTL_SECONDS,
      reopenEndedSessions: authOptions.reopenEndedSessions,
    });
  }

  /**
   * Handle transparent mode with allowAnonymous when no token is provided
   * This creates an anonymous session similar to public mode but for transparent auth
   */
  @Stage('handleAnonymousFallback', {
    filter: ({ state, scope }) => {
      // Only process if no token and auth is transparent with allowAnonymous
      if (state.token) return false;
      const authOptions = scope.auth?.options;
      if (!authOptions || !isTransparentMode(authOptions)) return false;
      return (authOptions as TransparentAuthOptions).allowAnonymous === true;
    },
  })
  async handleAnonymousFallback() {
    this.logger.verbose('handleAnonymousFallback: creating anonymous session (transparent-anon)');
    const authOptions = this.scope.auth?.options as TransparentAuthOptions | undefined;
    const scopes = authOptions?.anonymousScopes ?? ['anonymous'];

    // Use shared helper for anonymous session creation
    this.createAnonymousSession({
      authMode: 'transparent-anon',
      issuer: 'transparent-anon',
      scopes,
      sessionIdHeader: this.state.sessionIdHeader,
    });
  }

  @Stage('requireAuthorizationHeader', {
    filter: ({ state, scope }) => {
      // Don't require auth if we already have an authorization header
      if (state.authorizationHeader) return false;
      // Don't require auth in public mode
      const authOptions = scope.auth?.options;
      if (authOptions && isPublicMode(authOptions)) return false;
      // Don't require auth if transparent mode with allowAnonymous (handled by handleAnonymousFallback)
      if (authOptions && isTransparentMode(authOptions)) {
        if ((authOptions as TransparentAuthOptions).allowAnonymous === true) return false;
      }
      return true;
    },
  })
  async requireAuthorizationOrChallenge() {
    this.logger.verbose('requireAuthorizationOrChallenge: returning 401');
    this.respond({
      kind: 'unauthorized',
      prmMetadataHeader: this.state.required.prmMetadataHeader,
    });
  }

  /**
   * If Authorization is a JWT:
   *  - Attempt verification against any known / cached public keys we have (gateway/local)
   *  - If verification fails → 401
   *  - If verification ok → capture payload
   * If NOT a JWT:
   *  - we do NOT attempt verification, just pass the raw token through
   */
  @Stage('verifyIfJwt')
  async verifyIfJwt() {
    const jwks = this.get(JwksService); // TODO: fix providers
    const token = this.state.token;

    // Handle missing/empty token (e.g., "Bearer " or non-Bearer scheme like "Basic xxx")
    // When authorizationHeader exists but extractBearerToken returns undefined,
    // we should return 401 rather than throwing an error
    if (!token) {
      this.logger.warn('verifyIfJwt: missing or empty bearer token, returning 401');
      this.respond({
        kind: 'unauthorized',
        prmMetadataHeader: this.state.required.prmMetadataHeader,
      });
      return;
    }

    if (!isJwt(token)) {
      // Non-JWT tokens are not supported - require JWT for verification
      this.logger.warn('verifyIfJwt: token is not a JWT, returning 401');
      this.respond({
        kind: 'unauthorized',
        prmMetadataHeader: buildInvalidTokenHeader(this.state.required.prmUrl, 'Token is not a valid JWT'),
      });
      return;
    }

    // Best-effort verification using locally known keys (gateway/local provider cache).
    // Add defensive null check for this.scope.auth (consistent with line 130)
    const auth = this.scope.auth;
    if (!auth) {
      this.logger.warn('verifyIfJwt: auth registry not available, returning 401');
      this.respond({
        kind: 'unauthorized',
        prmMetadataHeader: this.state.required.prmMetadataHeader,
      });
      return;
    }

    let verify: Promise<VerifyResult>;
    /** The issuers that this server's own tokens name. */
    let ownIssuers: string[] = [];
    const authOptions = auth.options;

    // Transparent mode uses remote provider's keys, all other modes use local keys
    const mode = isTransparentMode(authOptions) ? 'transparent' : 'gateway';
    this.logger.verbose(`verifyIfJwt: verifying using ${mode} mode`);
    if (isTransparentMode(authOptions)) {
      const primary = authOptions as TransparentAuthOptions;
      const issuer = auth.issuer;
      const providerRefs: ProviderVerifyRef[] = [
        {
          id: primary.providerConfig?.id ?? 'default',
          issuerUrl: issuer,
          additionalIssuers: primary.providerConfig?.additionalIssuers,
          verifyIssuer: primary.providerConfig?.verifyIssuer,
          jwks: primary.providerConfig?.jwks,
          jwksUri: primary.providerConfig?.jwksUri,
        },
      ];
      verify = jwks.verifyTransparentToken(token, providerRefs);
    } else {
      // Public or orchestrated (gateway) mode — verify the token's signature +
      // expiration using the auth instance's own keys (`signKey`, else JWT_SECRET), and that
      // it was issued by this instance for THIS resource (#269): another server
      // with the same JWT_SECRET holds the same key. Verification lives in
      // LocalPrimaryAuth.verifyGatewayToken rather than in JwksService.
      // In local and remote mode, `auth.expectedAudience` lists the audiences
      // this server accepts in place of the request's resource URL, as in
      // transparent mode (so the check doesn't depend on the Host header).
      const configuredAudience = isOrchestratedMode(authOptions) ? authOptions.expectedAudience : undefined;
      const resource = computeResource(this.rawInput.request, this.scope.entryPath, this.scope.routeBase);
      // The issuer the token endpoint named for a request like this one, or one of the issuers of the
      // other `expectedAudience` addresses (`LocalPrimaryAuth.acceptedIssuersFor`).
      const issuer = (auth as Partial<LocalPrimaryAuth>).acceptedIssuersFor?.(this.rawInput.request);
      ownIssuers = [auth.issuer].concat(issuer ?? []);
      verify = auth.verifyGatewayToken(token, this.state.required.baseUrl, configuredAudience ?? resource, issuer);
    }

    const result = await verify;

    if (result.ok) {
      this.state.set({ jwtPayload: result.payload });
      const principalIssuer = transparentPrincipalIssuer(auth, result.issuer);
      if (principalIssuer !== undefined) this.state.set('principalIssuer', principalIssuer);
      // Only a token this server signed names its user's issuer in `sub_id`; a provider's token never does here.
      const signedHere = isOrchestratedMode(authOptions) ? (auth as Partial<LocalPrimaryAuth>) : undefined;
      const subjectIssuer = signedHere?.principalIssuerOf?.(result.payload ?? {});
      if (subjectIssuer !== undefined) {
        this.state.set('principalIssuer', subjectIssuer);
      }

      // Validate audience (RFC 8707 / MCP Authorization spec) in transparent
      // mode. Transparent tokens are verified against an EXTERNAL IdP's shared
      // JWKS, so a valid signature only proves the IdP minted the token — not
      // that it was minted for THIS resource. The `aud` claim is the sole
      // binding to this server; without this gate a token issued to the same
      // IdP for a different service authenticates here unchanged
      // (GHSA-hvvp-67p3-j379). Gateway/public tokens are audience-checked in
      // LocalPrimaryAuth.verifyGatewayToken above (#269): a server started with
      // the same JWT_SECRET signs with the same key.
      if (isTransparentMode(authOptions)) {
        const expectedAudiences = transparentTokenAudiences(
          authOptions as TransparentAuthOptions,
          this.state.required.baseUrl,
          this.scope,
        );
        const audResult = validateAudience(result.payload?.['aud'] as string | string[] | undefined, {
          expectedAudiences,
          // A token with no `aud` claim is accepted only with `requireAudience: false`.
          allowNoAudience: (authOptions as TransparentAuthOptions).requireAudience === false,
        });
        if (!audResult.valid) {
          this.logger.warn(
            expectedAudiences.length > 0
              ? 'verifyIfJwt: audience validation failed'
              : 'verifyIfJwt: no token audience is configured, so a token with an aud claim is refused: set ' +
                  'auth.expectedAudience (or FRONTMCP_PUBLIC_URL, or allowed hosts), or ' +
                  'auth.audienceFromRequestHost: true while migrating',
            { error: audResult.error },
          );
          this.respond({
            kind: 'unauthorized',
            prmMetadataHeader: buildInvalidTokenHeader(
              this.state.required.prmUrl,
              audResult.error ?? 'Token audience is not valid for this resource',
            ),
          });
          return;
        }
      }

      // Check required scopes (RFC 6750 §3.1 — insufficient_scope → 403)
      const requiredScopes = (authOptions as Record<string, unknown> | undefined)?.['requiredScopes'] as
        | string[]
        | undefined;
      if (requiredScopes && requiredScopes.length > 0) {
        const tokenScopes = scopesFromClaims(result.payload);
        const hasAll = requiredScopes.every((s: string) => tokenScopes.includes(s));
        if (!hasAll) {
          this.logger.warn('verifyIfJwt: insufficient scopes', {
            required: requiredScopes,
            actual: tokenScopes,
          });
          this.respond({
            kind: 'forbidden',
            prmMetadataHeader: buildInsufficientScopeHeader(this.state.required.prmUrl, requiredScopes),
          });
          return;
        }
      }

      return;
    }
    const namedIssuer = decodeJwtPayloadSafe(token)?.['iss'];
    const isOwnToken = typeof namedIssuer === 'string' && ownIssuers.includes(namedIssuer);
    if (isPublicMode(authOptions) && !isOwnToken) {
      // With `foreignTokens: 'anonymous'` the JWT of another issuer is ignored like a bearer that is not a JWT, and
      // the request gets exactly what one without a token gets. A token of its own that fails a check is invalid.
      if (authOptions.foreignTokens === 'anonymous') {
        this.logger.verbose('verifyIfJwt: serving a JWT this server does not verify as an anonymous caller');
        this.servePublicAnonymously(authOptions);
        return;
      }
      noteForeignTokenRefused(this.logger);
    }
    this.logger.warn('verifyIfJwt: JWT verification failed', { error: result.error });
    this.respond({
      kind: 'unauthorized',
      prmMetadataHeader: buildInvalidTokenHeader(
        this.state.required.prmUrl,
        result.error ?? 'Token verification failed',
      ),
    });
  }

  /**
   * A verified token names its caller (RFC 9068 §2.2 requires `sub`; a client's own token may name the
   * client in `client_id` or `azp` instead). One that names no one, or a person's token without `sub`,
   * is refused rather than served as an anonymous caller or as its client.
   *
   * In transparent mode the token comes from the provider. A subject in the `anon:` namespace (which
   * FrontMCP keeps for the callers it serves without a token) reads as an anonymous caller, so a server
   * that admits none (`allowAnonymous` false or unset) refuses it too, rather than serve an anonymous
   * caller it was configured to refuse. With `allowAnonymous: true` it is served as anonymous, as before:
   * such a server serves anyone without a token that way (a FrontMCP server in local mode hands out such
   * tokens to the servers that trust it).
   */
  @Stage('deriveUser')
  async deriveUser() {
    const user = deriveTypedUser(this.state.required.jwtPayload ?? {});
    if (!user.sub) {
      this.logger.warn('deriveUser: verified token names no subject, returning 401');
      this.respond({
        kind: 'unauthorized',
        prmMetadataHeader: buildInvalidTokenHeader(
          this.state.required.prmUrl,
          'Token names no subject: it has no sub, and it is not a client token with a client_id or azp',
        ),
      });
      return;
    }
    const authOptions = this.scope.auth?.options;
    if (
      authOptions &&
      isTransparentMode(authOptions) &&
      (authOptions as TransparentAuthOptions).allowAnonymous !== true &&
      isAnonymousSubject(user.sub)
    ) {
      this.logger.warn(
        'deriveUser: provider token names a subject in the anon: namespace and allowAnonymous is off, returning 401',
      );
      this.respond({
        kind: 'unauthorized',
        prmMetadataHeader: buildInvalidTokenHeader(
          this.state.required.prmUrl,
          'Token subject is in the anon: namespace of anonymous callers, and this server admits none',
        ),
      });
      return;
    }
    const tenantOptions = this.scope.auth?.options as TokenTenantOptions | undefined;
    const { principalIssuer, required } = this.state;
    const { tenant, accepted, unlistedTenant } = tokenTenantOf(
      required.jwtPayload ?? {},
      tenantOptions,
      principalIssuer,
    );
    if (unlistedTenant !== undefined) {
      const named = { issuer: principalIssuer, tenant: unlistedTenant };
      this.logger.warn(`deriveUser: ${UNLISTED_TENANT_MESSAGE}`, named);
    }
    if (!accepted) {
      this.logger.warn('deriveUser: verified token names no tenant that this server accepts, returning 401');
      this.respond({
        kind: 'unauthorized',
        prmMetadataHeader: buildInvalidTokenHeader(this.state.required.prmUrl, 'Token names no tenant'),
      });
      return;
    }
    this.state.set('user', user);
    this.state.set('principal', await this.principalOf(this.state.required.jwtPayload ?? {}));
    if (tenantOptions?.tenant !== undefined) this.state.set('tenant', tenant);
  }

  /** Who the verified token speaks for: as its claims name it, or as the auth options' `principal` resolver decides. */
  private principalOf(claims: Record<string, unknown>): Promise<AuthPrincipal> {
    const resolver = (this.scope.auth?.options as { principal?: PrincipalResolver } | undefined)?.principal;
    return resolvePrincipal(claims, resolver, (message) => this.logger.error(`deriveUser: ${message}`));
  }

  /**
   * Parse the session header (mcp-session-id)
   * - If session id is present, validate it
   * - If valid, capture the session info
   * - If NOT valid, ignore (no session)
   */
  @Stage('parseSessionHeader')
  async parseSessionHeader() {
    const {
      sessionIdHeader,
      required: { token },
    } = this.state;

    const session = parseSessionHeader(sessionIdHeader, token);
    this.logger.verbose('parseSessionHeader', { hasSessionId: !!sessionIdHeader, parsed: !!session });
    if (session) {
      this.state.set('session', session);
    }
  }

  @Stage('buildAuthorizedOutput')
  async buildAuthorizedOutput() {
    const {
      required: { token, user },
      session,
      principalIssuer,
      principal,
      tenant,
    } = this.state;

    this.logger.verbose('Session verified successfully', {
      sub: this.maskSub(user.sub),
      hasSession: !!session,
    });

    this.respond({
      kind: 'authorized',
      authorization: {
        token,
        user,
        principal: principal ?? detectPrincipal(user),
        session,
        ...(principalIssuer !== undefined && { principalIssuer }),
        ...(tenant !== undefined && { tenant }),
      },
    });
  }
}
