// options/shared.schemas.ts
// Shared configuration schemas used across auth modes

import { internalZ as z } from '@frontmcp/lazy-zod';
import type { StorageAdapter } from '@frontmcp/utils';

import { assertionGrantsConfigProblem, isAssertionGrantEntryId } from '../assertion-grants/assertion-grants.config';
import type {
  AssertionGrantsOptions,
  AssertionGrantsRateLimit,
  IdJagGrantEntry,
} from '../assertion-grants/assertion-grants.types';
import { wagEntryOverlap } from '../assertion-grants/wag/wag.config';
import { wagEntrySchema, wagRateLimitSchema, wagRegistryOptionsSchema } from '../assertion-grants/wag/wag.schema';
import type { TenantResolver } from '../authorities/authorities.context';
import { jsonWebKeySetSchema, jwkSchema } from '../common/jwt.types';
import type { RawZodShape } from '../common/zod-utils';
import { DPOP_PROOF_MAX_AGE_SECONDS, DPOP_SIGNING_ALGORITHMS } from '../dpop/dpop.constants';
import { idJagEntryProblems, idJagPersonProblem, isSecureIdJagUrl } from '../id-jag/id-jag.config';
import {
  ID_JAG_MAX_ACCESS_TOKEN_TTL_SECONDS,
  ID_JAG_MAX_ASSERTION_LIFETIME_SECONDS,
  ID_JAG_MAX_SAML_LENGTH,
} from '../id-jag/id-jag.constants';
import { redisConfigSchema, type RedisConfig } from '../session/transport-session.types';
import type { PrincipalResolver } from '../session/utils/principal';
import type { IssuerTenants } from '../utils/issuer-tenants';
import { tokenEndpointAudienceClientProblem } from '../utils/token-endpoint-audience-clients';
import type {
  ClientAssertionsConfig,
  ConnectLinkConfig,
  DpopOptions,
  SecureStoreCustomBackend,
  StdioIdentityOptions,
  StdioIdentityResolver,
} from './interfaces';

// ============================================
// PUBLIC ACCESS CONFIG
// ============================================

/**
 * Public access configuration for tools, prompts and resources
 */
export const publicAccessConfigSchema = z.object({
  /**
   * Allow all tools or explicit whitelist
   * @default 'all'
   */
  tools: z.union([z.literal('all'), z.array(z.string())]).default('all'),

  /**
   * Allow all prompts or explicit whitelist
   * @default 'all'
   */
  prompts: z.union([z.literal('all'), z.array(z.string())]).default('all'),

  /**
   * Allow all resources or explicit whitelist. A resource is listed by its URI or name, a template by its
   * URI template or name. Left out, it follows `tools`: `'all'` when `tools` is `'all'`, and none when
   * `tools` is a list (`publicAccessResourcesOf`).
   */
  resources: z.union([z.literal('all'), z.array(z.string())]).optional(),

  /**
   * Rate limit per IP per minute
   * @default 60
   */
  rateLimit: z.number().default(60),
});

export type PublicAccessConfig = z.infer<typeof publicAccessConfigSchema>;
export type PublicAccessConfigInput = z.input<typeof publicAccessConfigSchema>;

// ============================================
// LOCAL SIGNING CONFIG
// ============================================

/**
 * Local signing configuration (for local auth mode)
 */
export const localSigningConfigSchema = z.object({
  /**
   * Private key to sign tokens with, in place of `JWT_SECRET` (HS256).
   * An RSA, EC or Ed25519 private JWK signs with its `alg` (default by key type) and is published at
   * `/.well-known/jwks.json`; a `Uint8Array` or `oct` JWK is an HMAC key and is never published.
   * @default HS256 with `JWT_SECRET`
   */
  signKey: jwkSchema.or(z.instanceof(Uint8Array)).optional(),

  /**
   * Public keys published at `/.well-known/jwks.json` beside the `signKey`'s, and accepted on verification
   * (e.g. a retired key's, while its tokens expire). Needs an RSA, EC or Ed25519 `signKey`.
   * @default the `signKey`'s public key only
   */
  jwks: jsonWebKeySetSchema.optional(),

  /**
   * Issuer identifier for tokens
   * @default auto-derived from server URL
   */
  issuer: z.string().optional(),
});

export type LocalSigningConfig = z.infer<typeof localSigningConfigSchema>;
export type LocalSigningConfigInput = z.input<typeof localSigningConfigSchema>;

// ============================================
// PROVIDER CONFIG (advanced sub-object)
// ============================================

/**
 * Advanced provider configuration options.
 * These are less commonly used and are grouped into an optional sub-object.
 */
export const providerConfigSchema = z.object({
  /** Provider display name */
  name: z.string().optional(),

  /**
   * Unique identifier for this provider
   * @default derived from provider URL
   */
  id: z.string().optional(),

  /**
   * Inline JWKS for offline token verification
   * Falls back to fetching from provider's /.well-known/jwks.json
   */
  jwks: jsonWebKeySetSchema.optional(),

  /** Custom JWKS URI if not at standard path */
  jwksUri: z.string().url().optional(),

  /**
   * Additional `iss` values to trust beyond the provider issuer URL.
   *
   * SECURITY: trusted verbatim — set only to issuers you control (e.g. a
   * gateway that re-mints tokens), never derived from request or token data.
   * Entries are trimmed and blank values are rejected (a blank issuer would
   * otherwise be trusted as `''`/`'/'`).
   */
  additionalIssuers: z.array(z.string().trim().min(1, 'additionalIssuers entries must be non-empty')).optional(),

  /**
   * Validate the token's `iss` claim against the provider issuer (and
   * {@link additionalIssuers}). Defaults to `true`.
   *
   * SECURITY: `false` disables issuer verification entirely — any token signed
   * by a provider JWKS key is accepted regardless of issuer. Only for a trusted
   * gateway whose re-minted issuer cannot be enumerated; prefer
   * `additionalIssuers` when the issuer set is known.
   */
  verifyIssuer: z.boolean().optional(),

  /**
   * Remote mode: without a `clientId`, register this server with the provider by
   * dynamic client registration (RFC 7591) at startup, and sign in with that client.
   * With a persistent `tokenStorage` the client is kept there (its secret encrypted
   * with `JWT_SECRET`) and reused across restarts and instances. Startup fails when
   * the registration fails. Ignored when `clientId` is set, and in transparent mode.
   * @default false
   */
  dcrEnabled: z.boolean().default(false),

  /** Authorization endpoint override */
  authEndpoint: z.string().url().optional(),

  /** Token endpoint override */
  tokenEndpoint: z.string().url().optional(),

  /**
   * Registration endpoint for `dcrEnabled`.
   * @default the `registration_endpoint` of the provider's RFC 8414 or OpenID metadata
   */
  registrationEndpoint: z.string().url().optional(),

  /** User info endpoint override */
  userInfoEndpoint: z.string().url().optional(),

  /**
   * Remote mode: read the provider's authorization, token, userinfo and JWKS endpoints from its RFC 8414 or
   * OpenID metadata at startup (the document whose `issuer` is `provider`); `authEndpoint`, `tokenEndpoint`,
   * `userInfoEndpoint` and `jwksUri` still override them. Startup fails when no such document is found. Unset,
   * the metadata is read when the config leaves one of those endpoints unset (BC2-024). When `false`, each
   * endpoint not overridden is `provider` followed by `/authorize`, `/token`, `/userinfo` and
   * `/.well-known/jwks.json`, as 1.x did by default. Ignored in transparent mode.
   * @default true when an endpoint is not set
   */
  discoveryEnabled: z.boolean().optional(),

  /**
   * Remote mode: the claims of the provider's id_token or userinfo to add to the token FrontMCP mints, beside
   * `sub`, `email` and `name`. A list adds each under its own name; a record maps a provider claim to the name
   * it gets in FrontMCP's token (`{ roles: 'idp_roles' }`, read with `authorities.claimsMapping`). A name FrontMCP
   * sets itself (`sub`, `iss`, `aud`, `exp`, `scope`, `roles`, …) is never overwritten. When unset, no other claim
   * is added, so identity-provider data stays out of FrontMCP's tokens unless listed, and a debug log names this
   * option the first time a provider sends one.
   * Ignored in transparent mode, whose tokens are the provider's own.
   * @default none
   */
  forwardClaims: z.union([z.array(z.string().min(1)), z.record(z.string().min(1), z.string().min(1))]).optional(),

  /** Remote mode: see {@link ProviderConfig.verifiesEmail} in `interfaces.ts`. */
  verifiesEmail: z.boolean().optional(),
});

export type ProviderConfig = z.infer<typeof providerConfigSchema>;
export type ProviderConfigInput = z.input<typeof providerConfigSchema>;

// ============================================
// REMOTE PROVIDER CONFIG (legacy, kept for internal use)
// ============================================

/**
 * Remote OAuth provider configuration (internal, full flat shape)
 * Used internally after flattening for compatibility.
 */
export const remoteProviderConfigSchema = z.object({
  /**
   * OAuth provider base URL
   * @example 'https://auth.example.com'
   */
  provider: z.string().url(),

  /**
   * Provider display name
   */
  name: z.string().optional(),

  /**
   * Unique identifier for this provider
   * @default derived from provider URL
   */
  id: z.string().optional(),

  /**
   * Inline JWKS for offline token verification
   * Falls back to fetching from provider's /.well-known/jwks.json
   */
  jwks: jsonWebKeySetSchema.optional(),

  /**
   * Custom JWKS URI if not at standard path
   */
  jwksUri: z.string().url().optional(),

  /**
   * Client ID for this MCP server
   */
  clientId: z.string().optional(),

  /**
   * Client secret (for confidential clients)
   */
  clientSecret: z.string().optional(),

  /**
   * Scopes to request from the upstream provider
   */
  scopes: z.array(z.string()).optional(),

  /**
   * Remote mode: without a `clientId`, register this server with the provider by
   * dynamic client registration (RFC 7591) at startup, and sign in with that client.
   * With a persistent `tokenStorage` the client is kept there (its secret encrypted
   * with `JWT_SECRET`) and reused across restarts and instances. Startup fails when
   * the registration fails. Ignored when `clientId` is set, and in transparent mode.
   * @default false
   */
  dcrEnabled: z.boolean().default(false),

  /**
   * Authorization endpoint override
   */
  authEndpoint: z.string().url().optional(),

  /**
   * Token endpoint override
   */
  tokenEndpoint: z.string().url().optional(),

  /**
   * Registration endpoint for `dcrEnabled`.
   * @default the `registration_endpoint` of the provider's RFC 8414 or OpenID metadata
   */
  registrationEndpoint: z.string().url().optional(),

  /**
   * User info endpoint override
   */
  userInfoEndpoint: z.string().url().optional(),
});

export type RemoteProviderConfig = z.infer<typeof remoteProviderConfigSchema>;
export type RemoteProviderConfigInput = z.input<typeof remoteProviderConfigSchema>;

// ============================================
// UPSTREAM PROVIDER CONFIG (local-mode federation)
// ============================================

/**
 * Declarative configuration for an upstream OAuth provider that the local-mode
 * MCP server orchestrates (e.g. GitHub, Slack, Jira). When `providers` are
 * declared on `mode: 'local'`, FrontMCP federates them at `/oauth/authorize`,
 * exchanges each provider's code at `/oauth/provider/{id}/callback`, stores the
 * tokens encrypted, and exposes them to tools via `this.orchestration.getToken(id)`.
 *
 * This mirrors the internal `UpstreamProviderConfig` consumed by
 * `LocalPrimaryAuth.registerProvider`. The endpoint fields accept the canonical
 * `authorizationEndpoint`/`tokenEndpoint` names as well as the shorter
 * `authorizeUrl`/`tokenUrl` aliases for ergonomics — at least one of each pair
 * must be provided. No PII is stored: only provider tokens (encrypted at rest).
 */
export const upstreamProviderSchema = z
  .object({
    /** Stable provider id (e.g. `'github'`). Used in `this.orchestration.getToken(id)`. */
    id: z.string().min(1),
    /** Human-readable display name. Defaults to `id` when omitted. */
    name: z.string().optional(),
    /** Authorization endpoint (canonical name). */
    authorizationEndpoint: z.string().url().optional(),
    /** Authorization endpoint (alias for {@link authorizationEndpoint}). */
    authorizeUrl: z.string().url().optional(),
    /** Token endpoint (canonical name). */
    tokenEndpoint: z.string().url().optional(),
    /** Token endpoint (alias for {@link tokenEndpoint}). */
    tokenUrl: z.string().url().optional(),
    /** OAuth client id issued by the upstream provider. */
    clientId: z.string().min(1),
    /** OAuth client secret (confidential clients). */
    clientSecret: z.string().optional(),
    /** Scopes to request from the upstream provider. */
    scopes: z.array(z.string()).optional(),
    /** User info endpoint (optional, used to enrich the session identity). */
    userInfoEndpoint: z.string().url().optional(),
    /** JWKS URI for upstream id_token validation (optional). */
    jwksUri: z.string().url().optional(),
    /**
     * The provider's issuer identifier (its OIDC `iss`). When set, an RFC 9207
     * `iss` on the provider's callback and the `iss` of its `id_token` must name
     * it (or one of {@link additionalIssuers}). Without it the provider's
     * `id_token` is not used for identity; `userInfoEndpoint` is asked instead.
     */
    issuer: z.string().url().optional(),
    /** Other issuer values this provider legitimately uses. */
    additionalIssuers: z.array(z.string().trim().min(1, 'additionalIssuers entries must be non-empty')).optional(),
    /** See {@link UpstreamProviderOptions.verifiesEmail}. */
    verifiesEmail: z.boolean().optional(),
  })
  .refine((p) => !!(p.authorizationEndpoint ?? p.authorizeUrl), {
    message: 'authorizationEndpoint (or authorizeUrl) is required',
    path: ['authorizationEndpoint'],
  })
  .refine((p) => !!(p.tokenEndpoint ?? p.tokenUrl), {
    message: 'tokenEndpoint (or tokenUrl) is required',
    path: ['tokenEndpoint'],
  })
  // Reject setting BOTH the canonical field and its alias — that masks a likely
  // misconfiguration (which URL wins is non-obvious).
  .refine((p) => !(p.authorizationEndpoint && p.authorizeUrl), {
    message: 'provide only one of authorizationEndpoint or authorizeUrl',
    path: ['authorizationEndpoint'],
  })
  .refine((p) => !(p.tokenEndpoint && p.tokenUrl), {
    message: 'provide only one of tokenEndpoint or tokenUrl',
    path: ['tokenEndpoint'],
  });

export type UpstreamProviderOptions = z.infer<typeof upstreamProviderSchema>;
export type UpstreamProviderOptionsInput = z.input<typeof upstreamProviderSchema>;

// ============================================
// LOCAL-AS DCR (Dynamic Client Registration) CONFIG
// ============================================

/**
 * A pre-registered (trusted) OAuth client for the LOCAL Authorization Server.
 *
 * Seeded into the in-memory client registry at startup so the authorize/token
 * flows accept it WITHOUT requiring a Dynamic Client Registration round-trip.
 * This is the declarative way to ship a known `client_id` (e.g. an internal
 * dashboard) without leaving `POST /oauth/register` open.
 *
 * No PII: only OAuth client metadata (ids, redirect URIs, grant/response types)
 * is stored — never end-user identity.
 */
export const localDcrClientSchema = z
  .object({
    /** Stable, pre-assigned client identifier the client authenticates with. */
    clientId: z.string().min(1),
    /**
     * Confidential-client secret. Omit for public clients
     * (`token_endpoint_auth_method: 'none'`, the default). Two while one replaces the other, the new one first.
     */
    clientSecret: z
      .union([z.string().min(1), z.tuple([z.string().min(1)]), z.tuple([z.string().min(1), z.string().min(1)])])
      .optional(),
    /** Exact redirect URIs this client is allowed to use: at least one for the `authorization_code` grant. */
    redirectUris: z.array(z.string().url()).default([]),
    /** Human-readable name shown on consent/login screens. */
    clientName: z.string().optional(),
    /**
     * Token-endpoint auth method. Defaults to `'none'` (public PKCE client). `private_key_jwt` needs `jwks` or
     * `jwksUri`, and is for a client of the `client_credentials` and jwt-bearer grants only.
     */
    tokenEndpointAuthMethod: z
      .enum(['none', 'client_secret_basic', 'client_secret_post', 'private_key_jwt'])
      .default('none'),
    /** The public keys a `private_key_jwt` client signs its client assertions with (RFC 7523). */
    jwks: jsonWebKeySetSchema.optional(),
    /** Where the client publishes them instead. */
    jwksUri: z.string().optional(),
    /** The life of the client's own tokens, in seconds. */
    accessTokenTtlSeconds: z.number().optional(),
    /** The ids of the apps the client may use for itself, on a server with `incrementalAuth`. */
    apps: z.array(z.string().min(1)).optional(),
    /**
     * Allowed grant types; without `refresh_token`, the client gets no refresh token. Defaults to
     * `authorization_code` and `refresh_token`. `client_credentials` also needs `auth.clientCredentials: true`, and
     * the jwt-bearer grant (ID-JAG) an `auth.assertionGrants` entry.
     */
    grantTypes: z
      .array(
        z.enum([
          'authorization_code',
          'refresh_token',
          'client_credentials',
          'urn:ietf:params:oauth:grant-type:jwt-bearer',
        ]),
      )
      .default(['authorization_code', 'refresh_token']),
    /** Allowed response types. Defaults to `['code']`. */
    responseTypes: z.array(z.enum(['code'])).default(['code']),
    /** Space-delimited scopes this client may be granted; a request for others is narrowed to these. */
    scope: z.string().optional(),
  })
  .superRefine((client, ctx) => {
    if (client.grantTypes.includes('authorization_code') && client.redirectUris.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['redirectUris'], message: 'At least one redirect_uri is required' });
    }
  });

export type LocalDcrClientConfig = z.infer<typeof localDcrClientSchema>;
export type LocalDcrClientConfigInput = z.input<typeof localDcrClientSchema>;

/**
 * Declarative control surface for the LOCAL Authorization Server's Dynamic
 * Client Registration endpoint (`POST /oauth/register`, RFC 7591) and the
 * client allowlist enforced at `/oauth/authorize`.
 *
 * IMPORTANT: this is the LOCAL-AS DCR config and is entirely distinct from the
 * upstream-provider `dcrEnabled`/`registrationEndpoint` fields on
 * {@link providerConfigSchema}/{@link remoteProviderConfigSchema}, which govern
 * registering THIS server as a client AGAINST an upstream IdP and are not read
 * by the local AS.
 *
 * Every field is optional. Omitting the whole `dcr` block preserves the
 * historical behavior exactly: DCR is enabled in dev and disabled in
 * production (via `isProduction()`), no allowlist is enforced, and no initial
 * access token is required.
 */
export const localDcrConfigSchema = z.object({
  /**
   * Whether `POST /oauth/register` is mounted/active and whether
   * `registration_endpoint` is advertised in AS metadata.
   *
   * When unset (default), the historical guard applies: enabled in
   * development, disabled in production. Set explicitly to force it on or off
   * regardless of `NODE_ENV`.
   */
  enabled: z.boolean().optional(),
  /**
   * Allowlist of redirect URIs. Each entry is matched EXACTLY or as a simple
   * glob (`*` matches any run of characters). When set, both DCR registrations
   * and `/oauth/authorize` requests are rejected unless their `redirect_uri`
   * matches an entry; an empty list permits none. When unset, no redirect_uri
   * allowlist is enforced.
   */
  allowedRedirectUris: z.array(z.string().min(1)).optional(),
  /**
   * Allowlist of client ids. When set, only these `client_id`s may register
   * (DCR registrations are forced to one of these ids) or be used at
   * `/oauth/authorize`; an empty list permits none. When unset, any client id is accepted (subject to the
   * other checks). CIMD URL client ids are validated by the CIMD layer and are
   * exempt from this allowlist.
   */
  allowedClientIds: z.array(z.string().min(1)).optional(),
  /**
   * Initial Access Token (RFC 7591 §3). When set, `POST /oauth/register`
   * requires an `Authorization: Bearer <token>` header that matches this value
   * (constant-time compared); requests without it (or with a wrong value) are
   * rejected `401 invalid_token`. When unset, registration is unauthenticated
   * (the historical behavior).
   */
  initialAccessToken: z.string().min(1).optional(),
  /**
   * Pre-registered trusted clients seeded into the registry at startup. These
   * are accepted by the authorize/token flows WITHOUT a DCR round-trip, which
   * lets you disable DCR entirely while still shipping known clients.
   */
  clients: z.array(localDcrClientSchema).optional(),
  /**
   * Maximum number of DYNAMICALLY-registered (DCR) clients kept in memory.
   * Once reached, further dynamic registrations are REJECTED (existing clients,
   * including confidential ones, are preserved — never evicted). A cap of `0`
   * disables dynamic registration entirely. Pre-registered / declarative
   * `clients` never count toward this cap. Defaults to 1000; guards against
   * unbounded memory growth from unauthenticated DCR.
   */
  maxDynamicClients: z.number().int().min(0).optional(),
  /**
   * How many registration requests one client IP may make in `windowMs` (default 60 s), counted before any other
   * check; past it `POST /oauth/register` answers 429 with `Retry-After`. Counted in the `throttle` storage when the
   * server has one, else in this process.
   */
  rateLimit: z
    .object({ maxRequests: z.number().int().min(1), windowMs: z.number().int().positive().optional() })
    .optional(),
});

export type LocalDcrConfig = z.infer<typeof localDcrConfigSchema>;
export type LocalDcrConfigInput = z.input<typeof localDcrConfigSchema>;

// ============================================
// FLATTENED REMOTE FIELDS
// Shared between transparent and remote modes
// ============================================

/**
 * Flattened remote provider fields for top-level use in auth schemas.
 * Basic fields (provider, clientId, clientSecret, scopes) are at top level.
 * Advanced fields are in the optional providerConfig sub-object.
 */
export const flatRemoteProviderFields = {
  /**
   * OAuth provider base URL (required)
   * @example 'https://auth.example.com'
   */
  provider: z.string().url(),

  /** Client ID for this MCP server */
  clientId: z.string().optional(),

  /** Client secret (for confidential clients) */
  clientSecret: z.string().optional(),

  /** Scopes to request from the upstream provider */
  scopes: z.array(z.string()).optional(),

  /** Advanced provider configuration */
  providerConfig: providerConfigSchema.optional(),
};

// ============================================
// TOKEN STORAGE CONFIG (BC-030: simplified)
// ============================================

/**
 * SQLite configuration for token storage.
 *
 * Mirrors the SQLite options consumed by `@frontmcp/storage-sqlite`. Unlike the
 * SDK's transport/session SQLite config, `path` is REQUIRED here: the auth layer
 * has no default-path resolver, so persistence is opt-in and explicit.
 */
export const tokenStorageSqliteSchema = z.object({
  /** Path to the `.sqlite` database file used for auth persistence. */
  path: z.string().min(1),

  /**
   * Encryption configuration for at-rest encryption of stored values.
   * Independent of the AES-GCM blob encryption already applied to upstream
   * provider tokens by the orchestrated-token store.
   */
  encryption: z
    .object({
      secret: z.string().min(1),
      /** `'rewrite'` binds the values of versions before 2.0.0 to their rows when the file is opened. */
      earlierValues: z.enum(['refuse', 'rewrite']).optional(),
    })
    .optional(),

  /**
   * Interval in milliseconds for purging expired keys.
   * @default 60000
   */
  ttlCleanupIntervalMs: z.number().int().nonnegative().optional(),

  /**
   * Enable WAL mode for better read concurrency.
   * @default true
   */
  walMode: z.boolean().optional(),

  /**
   * Milliseconds to wait for a lock held by another process before a write
   * fails with `SQLITE_BUSY`.
   * @default 5000
   */
  busyTimeoutMs: z.number().int().nonnegative().optional(),
});

export type TokenStorageSqliteConfig = z.infer<typeof tokenStorageSqliteSchema>;

/**
 * Token storage configuration for local/remote modes.
 *
 * - `'memory'` — in-memory storage (default; lost on restart).
 * - `{ redis }` — Redis-backed persistence.
 * - `{ sqlite }` — local SQLite-file persistence (survives restart, no Redis).
 * - `{ adapter }` — a `StorageAdapter` you built, such as `@frontmcp/edge`'s Durable Object store.
 */
export const tokenStorageConfigSchema = z.union([
  z.literal('memory'),
  z.object({ redis: redisConfigSchema }),
  z.object({ sqlite: tokenStorageSqliteSchema }),
  z.object({
    adapter: z.custom<StorageAdapter>((value) =>
      ['connect', 'disconnect', 'get', 'set', 'delete', 'keys'].every(
        (method) => typeof (value as Record<string, unknown> | null)?.[method] === 'function',
      ),
    ),
  }),
]);

export type TokenStorageConfig = z.infer<typeof tokenStorageConfigSchema>;
export type TokenStorageConfigInput = z.input<typeof tokenStorageConfigSchema>;

// ============================================
// SECURE STORE CONFIG (#470 — session secure-secret store)
// ============================================

/**
 * How a secure-store namespace is derived from the request:
 * - `user` (default): keyed by the authenticated subject (`sub`).
 * - `session`: keyed by the transport `sessionId`.
 * - `global`: a single server-wide namespace.
 */
export const secureStoreScopeSchema = z.enum(['user', 'session', 'global']);
export type SecureStoreScope = z.infer<typeof secureStoreScopeSchema>;

/**
 * At-rest encryption settings for the BUILT-IN secure-store backings (memory /
 * sqlite / redis). Ignored for a custom `{ backend }` backing (e.g. an OS
 * keychain), which owns its own at-rest protection.
 */
export const secureStoreEncryptionSchema = z.object({
  /**
   * Server pepper mixed into HKDF key derivation (defense-in-depth). Defaults to
   * `VAULT_SECRET`, else `JWT_SECRET`, at runtime when omitted (empty values count as unset).
   */
  pepper: z.string().min(1).optional(),
  /** `'rewrite'` binds the secrets of versions before 2.0.0 to their names when they are read. */
  earlierValues: z.enum(['refuse', 'rewrite']).optional(),
});
export type SecureStoreEncryptionConfig = z.infer<typeof secureStoreEncryptionSchema>;

/**
 * A custom secure-store backing. The framework does NOT bundle any native
 * dependency (keytar/wincred/libsecret); to use an OS keychain (or any other
 * store), supply an object implementing the `SecureStoreBackend` interface here.
 * Validated structurally (`get`/`set`/`delete`/`list` are functions), like the
 * other callback schemas in this file.
 */
export const secureStoreCustomBackendSchema = z.custom<SecureStoreCustomBackend>(
  (v) =>
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { get?: unknown }).get === 'function' &&
    typeof (v as { set?: unknown }).set === 'function' &&
    typeof (v as { delete?: unknown }).delete === 'function' &&
    typeof (v as { list?: unknown }).list === 'function',
  { message: 'secureStore.backend must implement get/set/delete/list (SecureStoreBackend)' },
);

/**
 * Common fields shared by the object-form secure-store configs (everything
 * except the `'memory'` string shorthand): the namespace scope, an optional
 * default TTL, and at-rest encryption settings.
 */
const secureStoreCommonFields = {
  /** Namespace scope. @default 'user' */
  scope: secureStoreScopeSchema.optional(),
  /** Default TTL (ms) for stored secrets. @default undefined (no expiry) */
  ttlMs: z.number().int().positive().optional(),
  /** What the keys of the built-in backings start with. @default `mcp:secret:<hash of info.name>:` */
  keyPrefix: z.string().min(1).optional(),
  /** At-rest encryption settings (built-in backings only). */
  encryption: secureStoreEncryptionSchema.optional(),
};

const secureStoreBackingSchemas = {
  sqlite: tokenStorageSqliteSchema,
  redis: redisConfigSchema,
  backend: secureStoreCustomBackendSchema,
};

/** Why the backing a secure-store config names cannot be used; a union alone says "Invalid input". */
function secureStoreBackingError(issue: { input?: unknown }): string | undefined {
  if (typeof issue.input !== 'object' || issue.input === null) return undefined;
  const config = issue.input as Record<string, unknown>;
  const named = Object.keys(secureStoreBackingSchemas).filter((backing) => config[backing] !== undefined);
  if (named.length > 1) return `secureStore takes one backing, not ${named.join(' and ')}`;
  for (const [backing, schema] of Object.entries(secureStoreBackingSchemas)) {
    if (config[backing] === undefined) continue;
    const nested = schema.safeParse(config[backing]).error?.issues[0];
    if (!nested) continue;
    const where = ['secureStore', backing, ...nested.path.map(String)].join('.');
    return nested.message.startsWith(where) ? nested.message : `${where}: ${nested.message}`;
  }
  return undefined;
}

/**
 * Secure-store configuration (#470). Mirrors the {@link tokenStorageConfigSchema}
 * selection pattern, plus a namespace `scope` and a pluggable custom `backend`:
 *
 * - `'memory'` — in-memory, AES-256-GCM-encrypted (default; lost on restart).
 * - `{ sqlite }` — local SQLite-file persistence (survives restart).
 * - `{ redis }` — Redis-backed persistence.
 * - `{ backend }` — a custom backing implementing `SecureStoreBackend` (e.g. an
 *   OS keychain). The framework bundles NO native dependency for this.
 *
 * The object forms additionally accept `scope`, `ttlMs`, and (for built-ins)
 * `encryption`.
 */
// Each variant names at most one backing: a backing it cannot use, or a second one, is refused rather than ignored
const noBacking = {
  sqlite: z.undefined().optional(),
  redis: z.undefined().optional(),
  backend: z.undefined().optional(),
};

export const secureStoreConfigSchema = z.union(
  [
    z.literal('memory'),
    z.object({ ...noBacking, sqlite: secureStoreBackingSchemas.sqlite, ...secureStoreCommonFields }),
    z.object({ ...noBacking, redis: secureStoreBackingSchemas.redis, ...secureStoreCommonFields }),
    z.object({ ...noBacking, backend: secureStoreBackingSchemas.backend, ...secureStoreCommonFields }),
    z.object({ ...noBacking, ...secureStoreCommonFields }),
  ],
  { error: secureStoreBackingError },
);

export type SecureStoreConfig = z.infer<typeof secureStoreConfigSchema>;
export type SecureStoreConfigInput = z.input<typeof secureStoreConfigSchema>;

// ============================================
// TOKEN REFRESH CONFIG
// ============================================

/**
 * Token refresh configuration
 */
export const tokenRefreshConfigSchema = z.object({
  /**
   * Enable automatic token refresh
   * @default true
   */
  enabled: z.boolean().default(true),

  /**
   * Refresh token before expiry by this many seconds
   * @default 60
   */
  skewSeconds: z.number().nonnegative().default(60),
});

export type TokenRefreshConfig = z.infer<typeof tokenRefreshConfigSchema>;
export type TokenRefreshConfigInput = z.input<typeof tokenRefreshConfigSchema>;

// ============================================
// SKIPPED APP BEHAVIOR
// ============================================

/**
 * Behavior when a tool from a skipped (not yet authorized) app is called
 */
export const skippedAppBehaviorSchema = z.enum(['anonymous', 'require-auth']);

export type SkippedAppBehavior = z.infer<typeof skippedAppBehaviorSchema>;

// ============================================
// CONSENT CONFIG
// ============================================

/**
 * Consent configuration for tool selection
 * Allows users to choose which MCP tools to expose to the LLM
 */
export const consentConfigSchema = z.object({
  /**
   * Enable consent flow for tool selection
   * When enabled, users can choose which tools to expose to the LLM
   * @default false
   */
  enabled: z.boolean().default(false),

  /**
   * Group tools by app in the consent UI
   * @default true
   */
  groupByApp: z.boolean().default(true),

  /**
   * Show tool descriptions in consent UI
   * @default true
   */
  showDescriptions: z.boolean().default(true),

  /**
   * Allow selecting all tools at once
   * @default true
   */
  allowSelectAll: z.boolean().default(true),

  /**
   * Require at least one tool to be selected
   * @default true
   */
  requireSelection: z.boolean().default(true),

  /**
   * Custom message to display on consent page
   */
  customMessage: z.string().optional(),

  /**
   * Remember consent for future sessions of the same user (and tenant), client and host its code returns to
   * @default true
   */
  rememberConsent: z.boolean().default(true),

  /**
   * Tools to exclude from consent (always available)
   * Useful for essential tools that should always be accessible
   */
  excludedTools: z.array(z.string()).optional(),

  /**
   * Tools to always include in consent (pre-selected)
   */
  defaultSelectedTools: z.array(z.string()).optional(),
});

export type ConsentConfig = z.infer<typeof consentConfigSchema>;
export type ConsentConfigInput = z.input<typeof consentConfigSchema>;

// ============================================
// FEDERATED AUTH CONFIG
// ============================================

/**
 * Federated authentication configuration
 */
export const federatedAuthConfigSchema = z.object({
  /**
   * How strictly to validate the OAuth state parameter on provider callbacks.
   * - 'strict': require exact match to stored state (default, safest)
   * - 'format': validate only "federated:{sessionId}:{nonce}" format
   * @default 'strict'
   */
  stateValidation: z.enum(['strict', 'format']).default('strict'),

  /**
   * Minimum number of upstream providers a user must link before a FrontMCP JWT
   * is minted. The federated callback refuses to issue a token until at least
   * this many providers have been authorized. Defaults to `1` at runtime when
   * `providers` are configured (i.e. "no JWT until ≥1 linked"). Left optional
   * here so existing configs without `providers` are completely unaffected.
   */
  minProviders: z.number().int().positive().optional(),

  /**
   * Provider ids that MUST be among the linked providers before a JWT is minted.
   * The federated callback rejects the login unless every id listed here is in
   * the user's selected providers. Optional — omit to allow any combination that
   * satisfies {@link minProviders}.
   */
  requiredProviders: z.array(z.string()).optional(),

  /**
   * Who names the user of a local sign-in that links an upstream provider and runs no `authenticate` verifier.
   * - 'provider': the account of the first provider linked (its issuer and subject), with that provider's email
   *   and name, and a sign-in must link one. The email typed on the sign-in page is ignored.
   * - 'email': the email typed on the sign-in page (or `anonymousSubject` with `requireEmail: false`), as in 1.x.
   *   The provider account does not change it.
   * @default 'provider'
   */
  subjectFrom: z.enum(['email', 'provider']).optional(),
});

export type FederatedAuthConfig = z.infer<typeof federatedAuthConfigSchema>;
export type FederatedAuthConfigInput = z.input<typeof federatedAuthConfigSchema>;

// ============================================
// INCREMENTAL AUTH CONFIG
// ============================================

/** The connect links of a local or remote server (#1694): see {@link ConnectLinkConfig}. */
export const connectLinkConfigSchema = z.object({
  requireSignedInBrowser: z.boolean().default(true),
  confirmationCode: z.boolean().optional(),
} satisfies RawZodShape<ConnectLinkConfig>);

/**
 * Progressive/Incremental authorization configuration
 * Allows users to authorize apps one at a time after initial auth
 */
export const incrementalAuthConfigSchema = z.object({
  /**
   * Enable incremental (progressive) authorization
   * When enabled, users can skip app authorizations during initial auth
   * and authorize individual apps later when needed
   * @default true
   */
  enabled: z.boolean().default(true),

  /**
   * Behavior when a tool from a skipped app is called
   * - 'anonymous': If app supports anonymous access, use it; otherwise require auth
   * - 'require-auth': Always require authorization (return auth_url)
   * @default 'anonymous'
   */
  skippedAppBehavior: skippedAppBehaviorSchema.default('anonymous'),

  /**
   * Allow users to skip app authorization during initial auth flow. With
   * `false`, a sign-in through the provider picker must link the provider of
   * every app with its own `auth`: the picker shows them checked and required,
   * and the callbacks refuse a sign-in that leaves one out or declines it.
   * @default true
   */
  allowSkip: z.boolean().default(true),

  /**
   * Show every provider on one picker page (`true`), or one per page (`false`):
   * the sign-in then walks the picker's providers in order, and each step
   * links or skips one of them (with Back to change an answer). Each step is
   * checked server-side: a CSRF token, and `allowSkip` and
   * `federatedAuth.requiredProviders` refuse skipping a required provider.
   * The last step carries the sign-in fields, and finishes the sign-in as the
   * one-page picker does. A custom `@AuthUi({ slot: 'federated' })` page gets
   * the step in `extras.step` (see `FederatedStep`).
   * @default true
   */
  showAllAppsAtOnce: z.boolean().default(true),

  /**
   * Opening an "authorize this app" link asks for a sign-in as the user it was made for, unless the browser that opens
   * it signed in here as that user. The sign-in must give a user the same subject every time: with `authenticate()`,
   * return `sub` or use `login.subject` with `strategy: 'per-account'`. `false` adds the app without a sign-in, in
   * whichever browser opens the link first. In `remote` mode the link always signs the user in at the provider, and
   * `false` has no effect.
   * @default true
   */
  requireSignIn: z.boolean().optional(),
});

export type IncrementalAuthConfig = z.infer<typeof incrementalAuthConfigSchema>;
export type IncrementalAuthConfigInput = z.input<typeof incrementalAuthConfigSchema>;

// ============================================
// CIMD (Client ID Metadata Documents) CONFIG
// Re-exported from sibling module
// ============================================
export {
  cimdCacheConfigSchema,
  cimdSecurityConfigSchema,
  cimdNetworkConfigSchema,
  cimdConfigSchema,
  type CimdCacheConfig,
  type CimdSecurityConfig,
  type CimdNetworkConfig,
  type CimdConfig,
  type CimdConfigInput,
} from '../cimd/cimd.types';

// Re-export types used from external modules
export type { RedisConfig };

/** `auth.tenant` of a mode that verifies tokens: a claim name, or a function of the claims. */
export const tenantResolverSchema = z.custom<TenantResolver>(
  (value) => (typeof value === 'string' && value !== '') || typeof value === 'function',
  { message: 'auth.tenant must be a claim name or a function of the claims' },
);

/** `auth.issuerTenants`: the tenants another issuer than the server's own may name, as a list per issuer or a function. */
export const issuerTenantsSchema = z.union([
  z.record(z.string().min(1), z.array(z.string().min(1))),
  z.custom<Exclude<IssuerTenants, Record<string, string[]>>>((value) => typeof value === 'function', {
    message: 'auth.issuerTenants must be a list of tenants per issuer, or a function (issuer, tenant) => boolean',
  }),
]);

/** The `principal` resolver of a mode that verifies tokens: a function of the claims and the detected principal. */
export const principalResolverSchema = z.custom<PrincipalResolver>((value) => typeof value === 'function', {
  message: 'auth.principal must be a function (claims, detected) => Partial<AuthPrincipal> | undefined',
});

/** `auth.stdio`: who calls a server over stdio, where no request carries a token. */
export const stdioIdentitySchema = z.object({
  identity: z.union([
    z.literal('env'),
    z.literal('os-user'),
    z.custom<StdioIdentityResolver>((value) => typeof value === 'function', {
      message: "auth.stdio.identity must be 'env', 'os-user' or a function (env) => claims",
    }),
  ]),
  token: z.string().min(1).optional(),
} satisfies RawZodShape<StdioIdentityOptions>);

/** An `auth.assertionGrants.issuers` entry of the `id-jag` profile: an enterprise identity provider (SEP-990). */
export const idJagGrantEntrySchema = z
  .object({
    profile: z.literal('id-jag'),
    id: z
      .string()
      .refine(isAssertionGrantEntryId, { message: 'auth.assertionGrants entry ids are 1-64 of a-z, 0-9 and -' })
      .optional(),
    issuer: z.string().min(1),
    jwks: jsonWebKeySetSchema.optional(),
    jwksUri: z
      .string()
      .url()
      .refine(isSecureIdJagUrl, { message: 'auth.assertionGrants jwksUri must be https, or http on a loopback host' })
      .optional(),
    discovery: z.boolean().optional(),
    subjectPrefix: z.string().optional(),
    subjects: z.enum(['provider', 'server']).optional(),
    tenant: z.string().min(1).optional(),
    audTenants: z.record(z.string(), z.string()).optional(),
    tenants: z.array(z.string().min(1)).optional(),
    samlIssuer: z.string().min(1).max(ID_JAG_MAX_SAML_LENGTH).optional(),
    organization: z.string().min(1).optional(),
    verifiesEmail: z.boolean().optional(),
    apps: z.array(z.string().min(1)).optional(),
    accessTokenTtlSeconds: z.number().int().min(1).max(ID_JAG_MAX_ACCESS_TOKEN_TTL_SECONDS).optional(),
    maxAssertionLifetimeSeconds: z.number().int().min(1).max(ID_JAG_MAX_ASSERTION_LIFETIME_SECONDS).optional(),
    allowPublicClients: z.boolean().optional(),
  } satisfies RawZodShape<IdJagGrantEntry>)
  .superRefine((entry, ctx) => {
    for (const problem of idJagEntryProblems(entry)) {
      ctx.addIssue({ code: 'custom', message: idJagEntryMessage(entry, problem) });
    }
  });

function idJagEntryMessage({ id, issuer }: IdJagGrantEntry, problem: string): string {
  return `auth.assertionGrants.issuers id-jag entry '${id ?? issuer}': ${problem}`;
}

/** `auth.assertionGrants.resolveIssuer`. */
const resolveIssuerSchema = z.custom<NonNullable<AssertionGrantsOptions['resolveIssuer']>>(
  (value) => typeof value === 'function',
  { message: 'auth.assertionGrants.resolveIssuer must be a function (issuer) => entry or undefined' },
);

/** `auth.assertionGrants.resolvePerson`. */
const resolvePersonSchema = z.custom<NonNullable<AssertionGrantsOptions['resolvePerson']>>(
  (value) => typeof value === 'function',
  { message: 'auth.assertionGrants.resolvePerson must be a function (person) => { sub }, false or undefined' },
);

/** `auth.assertionGrants`: the issuers whose JWT authorization grants the token endpoint redeems, one entry per profile. */
export const assertionGrantsConfigSchema = z
  .object({
    issuers: z
      .array(
        z.discriminatedUnion('profile', [idJagGrantEntrySchema, wagEntrySchema], {
          error: "auth.assertionGrants.issuers entries need a profile: 'id-jag' or 'wag'",
        }),
      )
      .superRefine((issuers, ctx) => {
        const problem = assertionGrantsConfigProblem(issuers) ?? wagEntryOverlap(issuers);
        if (problem) ctx.addIssue({ code: 'custom', message: `auth.assertionGrants.issuers: ${problem}` });
      }),
    resolveIssuer: resolveIssuerSchema.optional(),
    resolvePerson: resolvePersonSchema.optional(),
    registry: wagRegistryOptionsSchema.optional(),
    allowPerInstanceReplay: z.boolean().optional(),
    tenantClaim: z.string().min(1).optional(),
    errorUri: z
      .string()
      .url()
      .refine((value) => /^https?:\/\//.test(value) && !value.includes('#'), {
        message: 'auth.assertionGrants.errorUri must be an http(s) URL without a fragment',
      })
      .optional(),
    genericErrors: z.boolean().optional(),
    rateLimit: z
      .object({
        perIp: z.union([z.literal(false), wagRateLimitSchema]).optional(),
      } satisfies RawZodShape<AssertionGrantsRateLimit>)
      .optional(),
  } satisfies RawZodShape<AssertionGrantsOptions>)
  .superRefine(({ issuers, resolvePerson }, ctx) => {
    if (resolvePerson) return;
    for (const entry of issuers) {
      if (entry.profile !== 'id-jag') continue;
      const problem = idJagPersonProblem(entry);
      if (problem) ctx.addIssue({ code: 'custom', message: idJagEntryMessage(entry, problem), path: ['issuers'] });
    }
  })
  .refine(({ issuers, registry, resolveIssuer }) => issuers.length > 0 || !!registry || !!resolveIssuer, {
    message:
      'auth.assertionGrants.issuers needs at least one entry, unless auth.assertionGrants.registry or ' +
      'auth.assertionGrants.resolveIssuer is set',
    path: ['issuers'],
  })
  .refine(
    ({ issuers, resolveIssuer, resolvePerson }) =>
      !resolvePerson || !!resolveIssuer || issuers.some(({ profile }) => profile === 'id-jag'),
    {
      message: "auth.assertionGrants.resolvePerson needs an entry with profile: 'id-jag', or resolveIssuer",
      path: ['resolvePerson'],
    },
  );

/** The removed `auth.idJag`, refused by name. */
export const removedIdJagSchema = z
  .never({ error: "auth.idJag was replaced by auth.assertionGrants.issuers with profile: 'id-jag'" })
  .optional();

/** `auth.assertionGrants` outside local and remote mode, refused with where such grants are redeemed instead. */
export const assertionGrantsOutsideTokenEndpointSchema = z
  .never({
    error:
      'auth.assertionGrants needs local or remote mode, where this server runs the token endpoint; in transparent ' +
      'mode the upstream authorization server redeems assertion grants (see the transparent-mode assertion grants recipe)',
  })
  .optional();

/** `auth.clientAssertions`: how `private_key_jwt` clients sign their client assertions (RFC 7523, RFC 10070). */
export const clientAssertionsConfigSchema = z.object({
  tokenEndpointAudienceClients: z
    .array(
      z.string().superRefine((entry, ctx) => {
        const problem = tokenEndpointAudienceClientProblem(entry);
        if (!problem) return;
        ctx.addIssue({ code: 'custom', message: `auth.clientAssertions.tokenEndpointAudienceClients: ${problem}` });
      }),
    )
    .optional(),
  allowPerInstanceReplay: z.boolean().optional(),
} satisfies RawZodShape<ClientAssertionsConfig>);

/** `auth.dpop`: DPoP-bound access tokens (RFC 9449, SEP-1932). */
export const dpopConfigSchema = z.object({
  required: z.boolean().optional(),
  algorithms: z.array(z.enum(DPOP_SIGNING_ALGORITHMS)).min(1).optional(),
  proofMaxAgeSeconds: z.number().int().min(1).max(DPOP_PROOF_MAX_AGE_SECONDS).optional(),
} satisfies RawZodShape<DpopOptions>);
