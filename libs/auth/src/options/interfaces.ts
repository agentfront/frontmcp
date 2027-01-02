// options/interfaces.ts
// Explicit TypeScript interfaces for better IDE autocomplete
//
// These interfaces mirror the Zod schemas but provide better autocomplete
// experience in IDEs. The schemas in *.schema.ts files are used for runtime
// validation, while these interfaces are used for type hints.
//
// IMPORTANT: Keep these interfaces in sync with the Zod schemas.
// The typecheck.ts file will fail to compile if they get out of sync.

import type { StorageAdapter } from '@frontmcp/utils';

import type { JWT_BEARER_GRANT_TYPE } from '../assertion-grants/assertion-grants.constants';
import type { AssertionGrantsOptions } from '../assertion-grants/assertion-grants.types';
import type { TenantResolver } from '../authorities/authorities.context';
import type { CimdConfigInput } from '../cimd';
import type { AuthLogger } from '../common';
import { type JSONWebKeySet, type JWK } from '../common/jwt.types';
import type { DpopSigningAlgorithm } from '../dpop/dpop.constants';
import type { RedisConfig } from '../session/transport-session.types';
import type { PrincipalResolver } from '../session/utils/principal';
import type { IssuerTenants } from '../utils/issuer-tenants';

// ============================================
// SHARED CONFIG INTERFACES
// ============================================

/**
 * Public access configuration for tools, prompts and resources
 */
export interface PublicAccessConfig {
  /**
   * Allow all tools or explicit whitelist, by name or app-qualified name (`desk.search`). A name more than one
   * app's tool has matches none of them: list those by their app-qualified names. `'all'` admits them all.
   * @default 'all'
   */
  tools?: 'all' | string[];

  /**
   * Allow all prompts or explicit whitelist, by name or app-qualified name. A name more than one app's prompt has
   * matches none of them: list those by their app-qualified names. `'all'` admits them all.
   * @default 'all'
   */
  prompts?: 'all' | string[];

  /**
   * Allow all resources or explicit whitelist: a resource by its URI, name or app-qualified name, a template by its
   * URI template, name or app-qualified name. A name more than one app's resource or template has matches none of
   * them; `'all'` admits them all. Reads count against `rateLimit`, as tool calls and prompt gets do.
   * @default `'all'` when `tools` is `'all'`; none when `tools` is a list
   */
  resources?: 'all' | string[];

  /**
   * Rate limit per IP per minute
   * @default 60
   */
  rateLimit?: number;
}

/**
 * Local signing configuration
 */
export interface LocalSigningConfig {
  /**
   * Private key to sign tokens with, in place of `JWT_SECRET` (HS256).
   * An RSA, EC or Ed25519 private JWK signs with its `alg` (default by key type) and is published at
   * `/.well-known/jwks.json`; a `Uint8Array` or `oct` JWK is an HMAC key and is never published.
   * @default HS256 with `JWT_SECRET`
   */
  signKey?: JWK | Uint8Array;

  /**
   * Public keys published at `/.well-known/jwks.json` beside the `signKey`'s, and accepted on verification
   * (e.g. a retired key's, while its tokens expire). Needs an RSA, EC or Ed25519 `signKey`.
   * @default the `signKey`'s public key only
   */
  jwks?: JSONWebKeySet;

  /**
   * Issuer identifier for tokens
   * @default auto-derived from server URL
   */
  issuer?: string;
}

/**
 * Advanced provider configuration (optional sub-object)
 */
export interface ProviderConfig {
  /** Provider display name */
  name?: string;

  /**
   * Unique identifier for this provider
   * @default derived from provider URL
   */
  id?: string;

  /**
   * Inline JWKS for offline token verification
   * Falls back to fetching from provider's /.well-known/jwks.json
   * Transparent mode publishes them at `/.well-known/jwks.json`, and does not start with a private or symmetric key.
   */
  jwks?: JSONWebKeySet;

  /** Custom JWKS URI if not at standard path */
  jwksUri?: string;

  /**
   * Additional issuer (`iss`) values to trust beyond the provider's issuer URL.
   *
   * By default a transparent-mode token is accepted only when its `iss` claim
   * equals the configured provider issuer. Some deployments front the IdP with
   * a gateway that re-mints tokens under a different issuer; list those exact
   * issuer strings here to trust them (each is matched with and without a
   * trailing slash).
   *
   * SECURITY: every value is trusted verbatim. Set it ONLY to issuers you
   * control — never derive it from request data or the token itself.
   */
  additionalIssuers?: string[];

  /**
   * Whether to validate the token's `iss` claim against the provider issuer
   * (and {@link additionalIssuers}).
   *
   * @default true — the issuer is always checked unless you opt out here.
   *
   * SECURITY: setting this to `false` DISABLES issuer verification entirely, so
   * any token signed by a key in the provider JWKS is accepted regardless of
   * who issued it. Only use it for a trusted gateway that re-mints tokens under
   * an unpredictable issuer you cannot enumerate with {@link additionalIssuers},
   * and compensate with strict audience/scope checks. Prefer
   * {@link additionalIssuers} whenever the set of issuers is known.
   */
  verifyIssuer?: boolean;

  /**
   * Remote mode: without a `clientId`, register this server with the provider by
   * dynamic client registration (RFC 7591) at startup, and sign in with that client.
   * With a persistent `tokenStorage` the client is kept there (its secret encrypted
   * with `JWT_SECRET`) and reused across restarts and instances. Startup fails when
   * the registration fails. Ignored when `clientId` is set, and in transparent mode.
   * @default false
   */
  dcrEnabled?: boolean;

  /** Authorization endpoint override */
  authEndpoint?: string;

  /** Token endpoint override */
  tokenEndpoint?: string;

  /**
   * Registration endpoint for `dcrEnabled`.
   * @default the `registration_endpoint` of the provider's RFC 8414 or OpenID metadata
   */
  registrationEndpoint?: string;

  /** User info endpoint override */
  userInfoEndpoint?: string;

  /**
   * Remote mode: read the provider's authorization, token, userinfo and JWKS endpoints from its RFC 8414 or
   * OpenID metadata at startup (the document whose `issuer` is `provider`); `authEndpoint`, `tokenEndpoint`,
   * `userInfoEndpoint` and `jwksUri` still override them. Startup fails when no such document is found. Unset,
   * the metadata is read when one of those endpoints is not set (BC2-024). With `false`, each endpoint not set
   * is `provider` followed by `/authorize`, `/token`, `/userinfo` and `/.well-known/jwks.json`, as 1.x did by
   * default. Ignored in transparent mode.
   * @default true when an endpoint is not set
   */
  discoveryEnabled?: boolean;

  /**
   * Remote mode: the claims of the provider's id_token or userinfo to add to the token FrontMCP mints, beside
   * `sub`, `email`, `name` and `auth_time`: a list adds each under its own name, a record maps a provider claim to the
   * name it gets (`{ roles: 'idp_roles' }`). A name FrontMCP sets itself is never overwritten. Unset, no other claim is
   * added, so identity-provider data stays out of FrontMCP's tokens unless listed. Ignored in transparent mode.
   * @default none
   */
  forwardClaims?: string[] | Record<string, string>;

  /** Remote mode: the provider checks its users' emails, which counts where it sends no `email_verified`. @default false */
  verifiesEmail?: boolean;
}

/**
 * Remote OAuth provider configuration (legacy full shape, kept for internal use)
 */
export interface RemoteProviderConfig {
  /**
   * OAuth provider base URL
   * @example 'https://auth.example.com'
   */
  provider: string;

  /** Provider display name */
  name?: string;

  /**
   * Unique identifier for this provider
   * @default derived from provider URL
   */
  id?: string;

  /**
   * Inline JWKS for offline token verification
   * Falls back to fetching from provider's /.well-known/jwks.json
   */
  jwks?: JSONWebKeySet;

  /** Custom JWKS URI if not at standard path */
  jwksUri?: string;

  /** Client ID for this MCP server */
  clientId?: string;

  /** Client secret (for confidential clients) */
  clientSecret?: string;

  /** Scopes to request from the upstream provider */
  scopes?: string[];

  /**
   * Remote mode: without a `clientId`, register this server with the provider by
   * dynamic client registration (RFC 7591) at startup, and sign in with that client.
   * With a persistent `tokenStorage` the client is kept there (its secret encrypted
   * with `JWT_SECRET`) and reused across restarts and instances. Startup fails when
   * the registration fails. Ignored when `clientId` is set, and in transparent mode.
   * @default false
   */
  dcrEnabled?: boolean;

  /** Authorization endpoint override */
  authEndpoint?: string;

  /** Token endpoint override */
  tokenEndpoint?: string;

  /**
   * Registration endpoint for `dcrEnabled`.
   * @default the `registration_endpoint` of the provider's RFC 8414 or OpenID metadata
   */
  registrationEndpoint?: string;

  /** User info endpoint override */
  userInfoEndpoint?: string;
}

/**
 * SQLite configuration for token storage.
 *
 * `path` is required: the auth layer has no default-path resolver, so SQLite
 * persistence is opt-in and explicit.
 */
export interface TokenStorageSqliteConfig {
  /** Path to the `.sqlite` database file used for auth persistence. */
  path: string;
  /** Optional at-rest value encryption (AES-256-GCM via HKDF-SHA256). */
  encryption?: { secret: string; earlierValues?: 'refuse' | 'rewrite' };
  /** Interval in ms for purging expired keys (default 60000). */
  ttlCleanupIntervalMs?: number;
  /** Enable WAL mode for better read concurrency (default true). */
  walMode?: boolean;
  /** Ms to wait for a lock held by another process before `SQLITE_BUSY` (default 5000). */
  busyTimeoutMs?: number;
}

/**
 * Token storage configuration (simplified, BC-030)
 *
 * - `'memory'` — in-memory storage (default; lost on restart).
 * - `{ redis: RedisConfig }` — Redis-backed persistence.
 * - `{ sqlite: TokenStorageSqliteConfig }` — local SQLite-file persistence.
 * - `{ adapter: StorageAdapter }` — a store you built; it must offer `deleteIfEquals` for single-use codes.
 */
export type TokenStorageConfig =
  'memory' | { redis: RedisConfig } | { sqlite: TokenStorageSqliteConfig } | { adapter: StorageAdapter };

// ============================================
// SECURE STORE CONFIG (#470)
// ============================================

/**
 * How a secure-store namespace is derived from the request:
 * - `user` (default): keyed by the authenticated subject (`sub`).
 * - `session`: keyed by the transport `sessionId`.
 * - `global`: a single server-wide namespace.
 */
export type SecureStoreScope = 'user' | 'session' | 'global';

/**
 * At-rest encryption settings for the built-in secure-store backings. Ignored
 * for a custom `{ backend }` backing.
 */
export interface SecureStoreEncryptionConfig {
  /** Server pepper mixed into HKDF key derivation. Defaults to `VAULT_SECRET`, else `JWT_SECRET` (empty values count as unset). */
  pepper?: string;
  /**
   * What to do with a secret that a version before 2.0.0 wrote, which is not bound to its name: `'refuse'` reads it as
   * missing, `'rewrite'` opens it and binds it to its name when it is read. For the time after an upgrade only.
   * @default 'refuse'
   */
  earlierValues?: 'refuse' | 'rewrite';
}

/**
 * A custom secure-store backing — an object implementing the four-method
 * `SecureStoreBackend` contract (e.g. an OS-keychain backend). Typed loosely
 * here (the strict `SecureStoreBackend` interface lives in `session/`) so the
 * options module stays free of session imports.
 */
export interface SecureStoreCustomBackend {
  get(namespace: string, key: string): Promise<string | null>;
  set(namespace: string, key: string, value: string, ttlMs?: number): Promise<void>;
  delete(namespace: string, key: string): Promise<boolean>;
  list(namespace: string): Promise<string[]>;
  dispose?(): Promise<void>;
}

/** Fields shared by the object-form secure-store configs. */
interface SecureStoreCommonConfig {
  /** Namespace scope. @default 'user' */
  scope?: SecureStoreScope;
  /** Default TTL (ms) for stored secrets. @default undefined (no expiry) */
  ttlMs?: number;
  /**
   * What the keys of the built-in backings start with. By default `mcp:secret:<hash>:`, which names the server
   * (`info.name`); a value stored under `mcp:secret:` before 2.0 is then read until its key is set or deleted. With a
   * prefix of your own, nothing else is read.
   */
  keyPrefix?: string;
  /** At-rest encryption settings (built-in backings only). */
  encryption?: SecureStoreEncryptionConfig;
}

/**
 * Secure-store configuration (#470) — the general session-scoped secure-secret
 * store backing for `this.secureStore`.
 *
 * - `'memory'` — in-memory, AES-256-GCM-encrypted (default; lost on restart).
 * - `{ sqlite }` — local SQLite-file persistence (survives restart).
 * - `{ redis }` — Redis-backed persistence.
 * - `{ backend }` — a custom backing (e.g. an OS keychain). No native dependency
 *   is bundled by the framework.
 *
 * The object forms also accept `scope`, `ttlMs`, and (for built-ins) `encryption`.
 */
export type SecureStoreConfig =
  | 'memory'
  | (SecureStoreCommonConfig & { sqlite?: never; redis?: never; backend?: never })
  | (SecureStoreCommonConfig & { sqlite: TokenStorageSqliteConfig })
  | (SecureStoreCommonConfig & { redis: RedisConfig })
  | (SecureStoreCommonConfig & { backend: SecureStoreCustomBackend });

/**
 * Token refresh configuration
 */
export interface TokenRefreshConfig {
  /**
   * Enable automatic token refresh
   * @default true
   */
  enabled?: boolean;

  /**
   * Refresh token before expiry by this many seconds
   * @default 60
   */
  skewSeconds?: number;
}

/**
 * Behavior when a tool from a skipped (not yet authorized) app is called
 */
export type SkippedAppBehavior = 'anonymous' | 'require-auth';

/**
 * Consent configuration for tool selection
 */
export interface ConsentConfig {
  /**
   * Enable consent flow for tool selection
   * @default false
   */
  enabled?: boolean;

  /**
   * Group tools by app in the consent UI
   * @default true
   */
  groupByApp?: boolean;

  /**
   * Show tool descriptions in consent UI
   * @default true
   */
  showDescriptions?: boolean;

  /**
   * Allow selecting all tools at once
   * @default true
   */
  allowSelectAll?: boolean;

  /**
   * Require at least one tool to be selected
   * @default true
   */
  requireSelection?: boolean;

  /** Custom message to display on consent page */
  customMessage?: string;

  /**
   * Remember consent for future sessions of the same user (and tenant), client and host its code returns to
   * @default true
   */
  rememberConsent?: boolean;

  /** Tools to exclude from consent (always available) */
  excludedTools?: string[];

  /** Tools to always include in consent (pre-selected) */
  defaultSelectedTools?: string[];
}

/**
 * Federated authentication configuration
 */
export interface FederatedAuthConfig {
  /**
   * How strictly to validate the OAuth state parameter on provider callbacks.
   * - 'strict': Validates the full state parameter matches the session (recommended)
   * - 'format': Only validates the state format is correct
   */
  stateValidation: 'strict' | 'format';

  /**
   * Minimum number of upstream providers a user must link before a FrontMCP JWT
   * is minted (defaults to 1 at runtime when `providers` are configured).
   */
  minProviders?: number;

  /**
   * Provider ids that MUST be linked before a JWT is minted.
   */
  requiredProviders?: string[];

  /**
   * Who names the user of a local sign-in that links an upstream provider and runs no `authenticate` verifier:
   * the account of the first provider linked, by its issuer and subject ('provider'), which also gives the email and
   * name, and a sign-in must link one; or the email typed on the sign-in page ('email', as in 1.x).
   * @default 'provider'
   */
  subjectFrom?: 'email' | 'provider';
}

/**
 * Declarative upstream OAuth provider for local-mode multi-provider
 * orchestration. See {@link LocalAuthOptionsInterface.providers}.
 */
export interface UpstreamProviderOptions {
  /** Stable provider id (e.g. `'github'`). */
  id: string;
  /** Human-readable display name. Defaults to `id`. */
  name?: string;
  /** Authorization endpoint (canonical name). */
  authorizationEndpoint?: string;
  /** Authorization endpoint (alias for {@link authorizationEndpoint}). */
  authorizeUrl?: string;
  /** Token endpoint (canonical name). */
  tokenEndpoint?: string;
  /** Token endpoint (alias for {@link tokenEndpoint}). */
  tokenUrl?: string;
  /** OAuth client id issued by the upstream provider. */
  clientId: string;
  /** OAuth client secret (confidential clients). */
  clientSecret?: string;
  /** Scopes to request from the upstream provider. */
  scopes?: string[];
  /** User info endpoint (optional). */
  userInfoEndpoint?: string;
  /** JWKS URI for upstream id_token validation (optional). */
  jwksUri?: string;
  /**
   * The provider's issuer identifier (its OIDC `iss`). When set, an RFC 9207
   * `iss` on the provider's callback and the `iss` of its `id_token` must name
   * it (or one of {@link additionalIssuers}). Without it the provider's
   * `id_token` is not used for identity; `userInfoEndpoint` is asked instead.
   */
  issuer?: string;
  /** Other issuer values this provider legitimately uses. */
  additionalIssuers?: string[];
  /** The provider checks its users' emails, which counts where it sends no `email_verified`. @default false */
  verifiesEmail?: boolean;
}

/**
 * A pre-registered (trusted) OAuth client for the LOCAL Authorization Server.
 * Seeded into the client registry at startup so the authorize/token flows
 * accept it without a Dynamic Client Registration round-trip. See
 * {@link LocalDcrConfig.clients}. No PII is stored — only OAuth client metadata.
 */
export interface LocalDcrClient {
  /** Stable, pre-assigned client identifier. */
  clientId: string;
  /**
   * Confidential-client secret. Omit for public (PKCE) clients. To replace a secret without a pause, set
   * `[newSecret, oldSecret]`: both work until the old one is removed. That ends none of the client's tokens.
   */
  clientSecret?: string | [string] | [string, string];
  /** Exact redirect URIs this client may use: at least one for the `authorization_code` grant. */
  redirectUris?: string[];
  /** Human-readable client name for consent/login screens. */
  clientName?: string;
  /**
   * Token-endpoint auth method. `private_key_jwt` needs {@link jwks} or {@link jwksUri}, and is for a client of the
   * `client_credentials` and jwt-bearer grants only.
   * @default 'none'
   */
  tokenEndpointAuthMethod?: 'none' | 'client_secret_basic' | 'client_secret_post' | 'private_key_jwt';
  /** The public keys a `private_key_jwt` client signs its client assertions with (RFC 7523). */
  jwks?: JSONWebKeySet;
  /**
   * Where the client publishes those keys, instead of `jwks`: https at a public address, or http on a loopback host,
   * without a redirect. They are kept for ten minutes, and read again for a key the set lacks, at most every 30 seconds.
   * While the address does not answer, or answers 5xx, 408 or 429, the last set counts for an hour at most; an empty set
   * ends it.
   */
  jwksUri?: string;
  /**
   * The life of the tokens the client gets for itself (`client_credentials`), in seconds. At most 3600.
   * @default 3600
   */
  accessTokenTtlSeconds?: number;
  /**
   * The ids of the apps the client may use for itself (`client_credentials`), on a server with `incrementalAuth`.
   * Unset, an app is allowed when its entries declare scopes (`authProviders`) and the token has all of them; an app
   * that declares none is not. The whole app is open then, also its entries that declare none.
   */
  apps?: string[];
  /**
   * Allowed grant types, enforced at the token endpoint: without `refresh_token`, the client gets no refresh token.
   * `client_credentials` (RFC 6749 §4.4) also needs {@link LocalAuthOptionsInterface.clientCredentials}, and a client
   * that authenticates. The jwt-bearer grant (an ID-JAG, SEP-990) also needs an `auth.assertionGrants` entry.
   * @default ['authorization_code', 'refresh_token']
   */
  grantTypes?: Array<'authorization_code' | 'refresh_token' | 'client_credentials' | typeof JWT_BEARER_GRANT_TYPE>;
  /**
   * Allowed response types.
   * @default ['code']
   */
  responseTypes?: Array<'code'>;
  /** Space-delimited scopes this client may be granted; a request for others is narrowed to these. */
  scope?: string;
}

/**
 * Declarative control surface for the LOCAL Authorization Server's Dynamic
 * Client Registration endpoint (`POST /oauth/register`) and client allowlist.
 *
 * IMPORTANT: distinct from the upstream-provider `dcrEnabled`/
 * `registrationEndpoint` fields on {@link ProviderConfig}/
 * {@link RemoteProviderConfig} (those register THIS server against an upstream
 * IdP and are not read by the local AS). Every field is optional; omitting the
 * whole `dcr` block preserves the historical behavior exactly (DCR enabled in
 * dev, disabled in production; no allowlist; no initial access token).
 */
export interface LocalDcrConfig {
  /**
   * Whether `POST /oauth/register` is active and `registration_endpoint` is
   * advertised. When unset, the historical guard applies (on in dev, off in
   * production).
   */
  enabled?: boolean;
  /**
   * Redirect-URI allowlist (exact match or simple `*` glob). When set, both DCR
   * registrations and `/oauth/authorize` reject a `redirect_uri` not on the
   * list, and an empty list permits none. When unset, no redirect_uri allowlist is enforced.
   */
  allowedRedirectUris?: string[];
  /**
   * Client-id allowlist. When set, only these ids may register or be used at
   * `/oauth/authorize` (CIMD URL client ids are exempt); an empty list permits none.
   * When unset, any id is accepted subject to the other checks.
   */
  allowedClientIds?: string[];
  /**
   * Initial Access Token (RFC 7591 §3). When set, `POST /oauth/register`
   * requires a matching `Authorization: Bearer <token>` header. When unset,
   * registration is unauthenticated (historical behavior).
   */
  initialAccessToken?: string;
  /**
   * Pre-registered trusted clients seeded at startup. Accepted by the
   * authorize/token flows without a DCR round-trip.
   */
  clients?: LocalDcrClient[];
  /**
   * Maximum number of dynamically-registered (DCR) clients kept in memory.
   * Once reached, further dynamic registrations are rejected (existing clients,
   * including confidential ones, are preserved — never evicted); `0` disables
   * dynamic registration. Pre-registered `clients` are exempt. Default: 1000.
   *
   * With a Redis or SQLite `tokenStorage`, registered clients are kept there too, for a refresh token's lifetime
   * after their registration or last token grant, so a restart or another instance on it knows them. The cap
   * counts the clients this process registered; clients read from the storage do not count.
   */
  maxDynamicClients?: number;
  /**
   * How many registration requests one client IP may make in `windowMs` (default 60 s), counted before any other
   * check; past it `POST /oauth/register` answers 429 with `Retry-After`. Counted in the `throttle` storage when the
   * server has one, else in this process.
   */
  rateLimit?: { maxRequests: number; windowMs?: number };
}

/** How `private_key_jwt` clients sign the assertions they authenticate with at `/oauth/token` (RFC 7523, RFC 10070). */
export interface ClientAssertionsConfig {
  /**
   * The clients whose assertions may name this server's token endpoint instead of its issuer. RFC 10070 allows the
   * issuer alone, so every other client is held to it. An entry is a client id, or an http(s) URL ending in `/` for
   * every client known by a URL below it. The endpoint must be the one the server's metadata publishes, and the only
   * audience. A `dcr.clients` entry counts only when its own id is listed.
   *
   * The list replaces the default one: `[...TOKEN_ENDPOINT_AUDIENCE_CLIENTS, 'my-client']` adds to it, and `[]` holds
   * every client to the issuer.
   * @default TOKEN_ENDPOINT_AUDIENCE_CLIENTS: ChatGPT, which signs for the token endpoint, and Claude, which does not say
   */
  tokenEndpointAudienceClients?: string[];
  /**
   * Accept that each instance records on its own what works once, so each accepts it once: with a persistent token
   * storage without a conditional write (Cloudflare KV), the use of connect links, "authorize this app" links and client
   * assertions; in memory in a distributed or serverless deployment, the used assertions of `dcr.clients`. The server
   * does not start otherwise. `assertionGrants.allowPerInstanceReplay` counts for them too.
   * @default false
   */
  allowPerInstanceReplay?: boolean;
}

/**
 * The connect links of this server: the `this.credentials` connect page, and the connect pages of `authProvidersVault`
 * providers that declare `connect` (#1694).
 */
export interface ConnectLinkConfig {
  /**
   * Open a connect link only in a browser that signed in to this server as the user the link was made for. The server
   * names the users who signed in in a browser in an HttpOnly cookie at the end of the sign-in. In any other browser,
   * the page refuses, and the link stays usable for the right user. Guards against a link that reaches someone else
   * (through the model, a log or a forwarded message) being used to connect a credential to that user, and against a
   * user being tricked into entering their secret on another user's link. Set `false` only when users never sign in
   * to this server in a browser, for example when tokens are issued by the client-credentials grant. The connect pages
   * then ask for a confirmation code instead (`confirmationCode` here, `authProvidersVault.confirmationCode` there).
   * @default true
   */
  requireSignedInBrowser?: boolean;

  /**
   * With `requireSignedInBrowser: false`, have the `this.credentials` connect page ask for a confirmation code, as the
   * pages of `authProvidersVault` do: a client that shows pages or forms by elicitation (on a server with
   * `elicitation: { enabled: true }`) shows the code to the user, and a wrong one uses one of the link's five attempts.
   * Any other client gets no link from a tool's `authProviders`. `false` turns the code off, with a startup warning:
   * whoever opens an unused link then connects a credential for its user. Where the signed-in browser binds the links,
   * this page asks for no code.
   * @default true
   */
  confirmationCode?: boolean;
}

/**
 * Progressive/Incremental authorization configuration
 */
export interface IncrementalAuthConfig {
  /**
   * Enable incremental (progressive) authorization
   * @default true
   */
  enabled?: boolean;

  /**
   * Behavior when a tool from a skipped app is called
   * @default 'anonymous'
   */
  skippedAppBehavior?: SkippedAppBehavior;

  /**
   * Allow users to skip app authorization during initial auth flow. With
   * `false`, a sign-in through the provider picker must link the provider of
   * every app with its own `auth`: the picker shows them checked and required,
   * and the callbacks refuse a sign-in that leaves one out or declines it.
   * @default true
   */
  allowSkip?: boolean;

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
  showAllAppsAtOnce?: boolean;

  /**
   * Opening an "authorize this app" link asks for a sign-in as the user it was made for, unless the browser that opens
   * it signed in here as that user. The sign-in must give a user the same subject every time: with `authenticate()`,
   * return `sub` or use `login.subject` with `strategy: 'per-account'`. `false` adds the app without a sign-in, in
   * whichever browser opens the link first. In `remote` mode the link always signs the user in at the provider, and
   * `false` has no effect.
   * @default true
   */
  requireSignIn?: boolean;
}

// ============================================
// LOCAL LOGIN CUSTOMIZATION + authenticate()
// (Checkpoint 3a — pluggable local-auth foundation)
// ============================================

/**
 * A single custom field rendered on the local-mode login page.
 *
 * Fields are declarative: FrontMCP renders them on the default login page and
 * forwards their submitted values to {@link LocalAuthOptionsInterface.authenticate}
 * as `input.fields`. No PII is persisted by FrontMCP — fields are passed
 * through to your verifier and never stored.
 */
export interface LoginFieldConfig {
  /** HTML input type. `hidden` fields are submitted but not shown. */
  type: 'text' | 'password' | 'email' | 'select' | 'hidden';
  /** Field label shown above the input. Defaults to the field key. */
  label?: string;
  /** Whether the browser should require a value before submit. */
  required?: boolean;
  /** Placeholder text for text/email/password inputs. */
  placeholder?: string;
  /** Options for a `select` field. Ignored for other types. */
  options?: Array<{ value: string; label: string }>;
}

/**
 * Subject derivation strategy for local logins.
 *
 * - `per-session` (default): every login yields a fresh subject (stateless).
 * - `per-account`: the value of {@link LoginSubjectConfig.fromField} is hashed
 *   as it was submitted into a stable subject, so the same account maps to the
 *   same `sub`. A login without that value gets a fresh subject.
 *
 * Applies when {@link LocalAuthOptionsInterface.authenticate} returns no `sub`.
 */
export interface LoginSubjectConfig {
  /** Login field whose submitted value seeds a stable subject. */
  fromField?: string;
  /** How the subject is derived. @default 'per-session' */
  strategy?: 'per-session' | 'per-account';
  /**
   * With `per-account`, set `true` when `authenticate()` takes a value and its lower-case form for one account (an email,
   * often): both then get one subject, as in 1.x. A verifier with other rules for what is one account returns `sub`.
   * @default false: two values that differ in letter case are two accounts
   */
  ignoreCase?: boolean;
}

/**
 * Declarative customization of the built-in local-mode login page.
 *
 * Set any of these to tailor the default `/oauth/authorize` login page without
 * replacing the OAuth flow. When `render` is provided it fully overrides the
 * built-in page; otherwise `fields` replace the default email/name inputs.
 */
export interface LoginConfig {
  /** Page heading. Defaults to "Sign In". */
  title?: string;
  /** Sub-heading shown under the title. */
  subtitle?: string;
  /** Logo image URL shown above the form. */
  logoUri?: string;
  /**
   * Fields of the login form, keyed by field name. They replace the built-in
   * email and name inputs, and the submitted values are forwarded to
   * {@link LocalAuthOptionsInterface.authenticate} as `input.fields[name]`.
   *
   * Without `authenticate`, the callback still requires an email (see
   * {@link LocalAuthOptionsInterface.requireEmail}): include a field named
   * `email`, or set `requireEmail: false`, or every sign-in is refused.
   */
  fields?: Record<string, LoginFieldConfig>;
  /**
   * Full HTML override for the login page. Receives a {@link LoginRenderContext}
   * and must return a complete HTML document string. When set, `title`,
   * `subtitle`, `logoUri`, and `fields` are NOT auto-rendered — you own the markup.
   */
  render?: (ctx: LoginRenderContext) => string;
  /** Controls how the authenticated subject (`sub`) is derived. */
  subject?: LoginSubjectConfig;
  /**
   * Accept the email typed on the built-in sign-in page with nothing checking it, so anyone who opens the page signs
   * in as any email (the token says `email_verified: false`). Without it, a production server in local mode refuses
   * to start unless `authenticate` verifies each sign-in or `providers` name the user.
   * @default false
   */
  unverified?: boolean;
}

/**
 * Context passed to a custom {@link LoginConfig.render} function. Carries the
 * client identity (CIMD `client_name`/`logo_uri` when available), requested
 * scopes, the pending-authorization id (must be submitted back), the callback
 * path to POST/GET to, the client's redirect and the `form-action` sources it
 * needs, the declared {@link LoginConfig.fields}, and a previous error message
 * (set when {@link AuthenticateResult} failed and the page is being re-rendered).
 */
export interface LoginRenderContext {
  /** OAuth client_id (or CIMD URL) of the requesting client. */
  clientId: string;
  /**
   * The client's name: its CIMD document's `client_name`, else the `client_name` it registered (DCR, or `clientName`
   * in `dcr.clients`), else `clientId`. The same on the page shown again after a failed `authenticate()`. The client
   * sends it itself, so print it escaped (`escapeHtml`). Cut to 64 characters for display, without control or
   * invisible formatting characters.
   */
  clientName: string;
  /** CIMD `logo_uri` when available. */
  logoUri?: string;
  /** Requested OAuth scopes. */
  scopes: string[];
  /** Pending-authorization id; MUST be submitted back as `pending_auth_id`. */
  pendingAuthId: string;
  /** Path the login form should submit to (the `/oauth/callback` endpoint). */
  callbackPath: string;
  /** The client's validated `redirect_uri`, where the callback sends a successful sign-in. Set by FrontMCP. */
  redirectUri?: string;
  /**
   * Whether the operator listed the client (`dcr.clients`, or `cimd.trustedClientIds`). Show the host of
   * `redirectUri` beside the name, and say when the client is not listed: its name is whatever it registered.
   * Set by FrontMCP.
   */
  clientListed?: boolean;
  /**
   * The CSP sources a page with its own `form-action` must allow beside `'self'`
   * (the `redirectUri`'s origin, or a native app's scheme). Browsers apply
   * `form-action` to the callback's redirect too, so `'self'` alone stops the
   * sign-in there. Set by FrontMCP.
   */
  formTargets?: string[];
  /** The declared custom login fields (may be empty). */
  fields: Record<string, LoginFieldConfig>;
  /** Error message to display when re-rendering after a failed authenticate(). */
  error?: string;
  /**
   * Submitted field values to pre-fill on re-render (set when the page is
   * re-rendered after a failed authenticate()). Keyed by field name. Values of
   * fields declared `type: 'password'` are left out.
   */
  values?: Record<string, string>;
}

/**
 * Input handed to {@link LocalAuthOptionsInterface.authenticate}: the submitted
 * login-field values keyed by field name. Built-in `email`/`name` fields are
 * included alongside any declared custom {@link LoginConfig.fields}.
 */
export interface AuthenticateInput {
  /** Submitted login-field values keyed by field name. */
  fields: Record<string, string>;
  /**
   * Present only when `authenticate()` is re-invoked from a mid-session
   * add-credential flow (Checkpoint 3b). Carries the framework-verified subject,
   * the credential key being connected, and the optional opaque context from the
   * original `requireConnect({ key, context })` call. When set, the verifier
   * should return `{ ok: true, credentials: [{ key, secret, … }] }` to ADD the
   * credential to the subject's session vault, created when the subject has none
   * yet (a new token is NOT minted).
   */
  resume?: {
    /** Framework-verified subject the credential is being connected for. */
    sub: string;
    /** Credential key being connected. */
    key: string;
    /** Optional opaque context forwarded from `requireConnect`. */
    context?: string;
  };
}

/**
 * Context handed to {@link LocalAuthOptionsInterface.authenticate}. Provides DI
 * access (`get`), a `fetch` for outbound calls, a scoped `logger`, and the
 * requesting client's identity.
 */
export interface AuthenticateContext {
  /** Resolve a provider/service from the DI container. */
  get<T>(token: unknown): T;
  /** Outbound fetch (use for verifying credentials against an upstream API). */
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  /** Scoped logger for diagnostics. */
  logger: AuthLogger;
  /** OAuth client_id (or CIMD URL) of the requesting client, when known. */
  clientId?: string;
  /** The client's name, as the sign-in page shows it (see {@link LoginRenderContext.clientName}). */
  clientName?: string;
}

/**
 * A credential the verifier wants FrontMCP to persist for the session.
 *
 * Persisted (Checkpoint 3b) into the built-in, AES-256-GCM-encrypted, per-session
 * credential vault keyed by the authenticated `sub`, and exposed to tools via
 * `this.credentials.get(key)` / `list()` / `requireConnect({ key })`. The vault
 * is enabled automatically in `local` (and `remote`) modes; a fresh authorize
 * rotates the vault so a reconnect starts empty.
 */
export interface AuthenticateCredential {
  /** Stable key the credential is stored under (e.g. provider id). */
  key: string;
  /** The secret value (token, api key, …). */
  secret: string;
  /** Optional non-secret metadata stored alongside the credential. */
  metadata?: Record<string, unknown>;
}

/**
 * Result of a successful local {@link LocalAuthOptionsInterface.authenticate}.
 */
export interface AuthenticateSuccess {
  ok: true;
  /**
   * Explicit subject. When omitted, the login subject strategy derives it: a fresh subject for each login
   * (`per-session`, the default), or the hash of the `login.subject.fromField` value (`per-account`).
   */
  sub?: string;
  /**
   * Custom claims to embed in the minted access token (namespaced to avoid clobbering reserved claims). `email` and
   * `name` among them are the token's: return the ones of the account you verified. Without an `email` here, one typed
   * in a field of the form is in the token with `email_verified: false`, and any other submitted one is left out. Return
   * `email_verified: true` beside an `email` you checked, for the rules that ask for it.
   */
  claims?: Record<string, unknown>;
  /** Per-session credentials to persist into the encrypted vault (`this.credentials`) — see {@link AuthenticateCredential}. */
  credentials?: AuthenticateCredential[];
  /** Optional informational message. */
  message?: string;
}

/**
 * Result of a failed local {@link LocalAuthOptionsInterface.authenticate}. The
 * login page is re-rendered with `message` shown to the user.
 */
export interface AuthenticateFailure {
  ok: false;
  /** Error message shown on the re-rendered login page. */
  message: string;
  /** Optional field name to focus/highlight on the re-rendered page. */
  retryField?: string;
}

/**
 * Discriminated union returned by {@link LocalAuthOptionsInterface.authenticate}.
 */
export type AuthenticateResult = AuthenticateSuccess | AuthenticateFailure;

/**
 * Custom verification step for local-mode logins.
 *
 * Receives the submitted login fields and a {@link AuthenticateContext}; returns
 * `{ ok: true, sub?, claims?, credentials? }` to mint a token, or
 * `{ ok: false, message, retryField? }` to reject the login and re-render the
 * page. When `authenticate` is configured, the built-in email requirement no
 * longer applies (the verifier decides what is required via its `fields`).
 */
export type AuthenticateFn = (input: AuthenticateInput, ctx: AuthenticateContext) => Promise<AuthenticateResult>;

// ============================================
// CUSTOM AUTH-UI SLOTS + EXTRAS (#469 — map form)
// ============================================

/**
 * Which built-in authorization page a custom React component replaces. Mirrors
 * the SDK-side `AuthSlot` and the `@frontmcp/ui/auth` client contract. A slot is
 * a KEY in {@link AuthUiMap}; its value is the relative `.tsx`/`.jsx` path.
 */
export type AuthSlot = 'login' | 'consent' | 'incremental' | 'federated' | 'error';

/**
 * Custom authorization-UI map: a slot → relative component file path. Each path
 * is a `.tsx`/`.jsx` source resolved RELATIVE TO THE CONFIG FILE that declared
 * it (the `@FrontMcp` / `@App` source directory, captured automatically — no
 * `fileURLToPath` needed); absolute paths pass through unchanged. The component
 * is transpiled server-side and client-rendered (esm.sh import-map). When a slot
 * is absent the built-in HTML page is served unchanged.
 *
 * @example
 * ```ts
 * ui: { login: './auth/login.tsx', consent: './auth/consent.tsx' }
 * ```
 */
export type AuthUiMap = Partial<Record<AuthSlot, string>>;

/**
 * Server-side accumulator-aware context handed to an {@link AuthExtraHandler}.
 * Intentionally minimal and PII-free: the extra name, the pending-auth id (for
 * correlation), and the items already accepted for this extra.
 */
export interface AuthExtraContext {
  /** The extra name being handled (the `action` posted by the page). */
  name: string;
  /** The pending authorization id this submission belongs to (when known). */
  pendingAuthId?: string;
  /** Items already accepted for this extra (the current accumulator). */
  current: unknown[];
}

/**
 * Result an {@link AuthExtraHandler} returns. The handler only hands back the
 * NEW items it accepted; the framework merges them into the per-pending-auth
 * accumulator and echoes the full map back to the page (so `useAddedItems(name)`
 * reflects them on re-render).
 */
export interface AuthExtraResult {
  /** Whether the field was accepted. */
  ok: boolean;
  /** Human-readable validation error when `ok` is false. */
  error?: string;
  /** Items to APPEND to this extra's accumulator on success. */
  addedItems?: unknown[];
  /** Free-form side-effect data echoed back to the client. */
  sideEffects?: Record<string, unknown>;
}

/**
 * A server handler for a custom auth-UI extra (`auth.extras[name]`). Receives the
 * page's validated field submission and the {@link AuthExtraContext}; returns
 * (or resolves to) an {@link AuthExtraResult}. Replaces the old `@AuthExtra`
 * class — a plain function keyed by the extra name.
 *
 * @example
 * ```ts
 * extras: {
 *   'envs:add': async (input, ctx) => {
 *     const key = String(input.key ?? '').trim();
 *     if (!key) return { ok: false, error: 'key required' };
 *     return { ok: true, addedItems: [{ key, value: input.value }] };
 *   },
 * }
 * ```
 */
export type AuthExtraHandler = (
  input: Record<string, unknown>,
  ctx: AuthExtraContext,
) => Promise<AuthExtraResult> | AuthExtraResult;

/** Custom auth-UI extras map: extra name → server handler function. */
export type AuthExtrasMap = Record<string, AuthExtraHandler>;

// ============================================
// DPOP
// ============================================

/**
 * DPoP-bound access tokens (RFC 9449), as the MCP DPoP extension (SEP-1932, a draft) profiles them. With this option the
 * server verifies the `DPoP` proof of every request that presents a token bound to a key (`cnf.jkt`), and advertises
 * `dpop_signing_alg_values_supported`; in local and remote mode its token endpoint binds the tokens it issues to the
 * key of a request that sends a proof. Each proof is accepted once by the instances that share the `tokenStorage` of
 * local and remote mode, else the server's store (`redis`, `sqlite`, `jobs.store`, `events.store`, `idempotency.store`).
 */
export interface DpopOptions {
  /** Refuse every token that is not DPoP-bound (`dpop_bound_access_tokens_required`). @default false */
  required?: boolean;
  /** The algorithms a proof may use. @default every asymmetric algorithm FrontMCP verifies */
  algorithms?: DpopSigningAlgorithm[];
  /** How far a proof's `iat` may be from now, at most 300. @default 300 */
  proofMaxAgeSeconds?: number;
}

// ============================================
// STDIO IDENTITY
// ============================================

/** The claims a stdio caller's identity carries, as a verified token's payload would: `sub` and any others. */
export interface StdioIdentityClaims {
  sub: string;
  [claim: string]: unknown;
}

/** Builds a stdio caller's identity from the process environment; `undefined` leaves the caller anonymous. */
export type StdioIdentityResolver = (
  env: Readonly<Record<string, string | undefined>>,
) => StdioIdentityClaims | undefined | Promise<StdioIdentityClaims | undefined>;

/**
 * Who calls a server over stdio, where no request carries a token. Read once at startup; a failure stops the server.
 * - `'env'`: a token verified exactly as an HTTP bearer is, by the server's auth mode. It is `token`, else the
 *   `FRONTMCP_STDIO_TOKEN` environment variable.
 * - `'os-user'`: the local OS user, unverified (`sub` is `os-user:<name>`, with no scopes or roles). Only a mode that
 *   admits anonymous callers accepts it.
 * - a function of the environment: its claims are used as a verified token's (a keychain, a CLI's stored login).
 */
export interface StdioIdentityOptions {
  identity: 'env' | 'os-user' | StdioIdentityResolver;
  /** The token `'env'` verifies. @default process.env.FRONTMCP_STDIO_TOKEN */
  token?: string;
}

// ============================================
// AUTH MODE INTERFACES
// ============================================

export interface PublicAuthOptionsInterface {
  mode: 'public';
  issuer?: string;
  sessionTtl?: number;
  anonymousScopes?: string[];
  publicAccess?: PublicAccessConfig;
  /**
   * Public keys published at `/.well-known/jwks.json` beside the `signKey`'s, and accepted on verification
   * (e.g. a retired key's, while its tokens expire). Needs an RSA, EC or Ed25519 `signKey`.
   * @default the `signKey`'s public key only
   */
  jwks?: JSONWebKeySet;
  /**
   * Private key to sign tokens with, in place of `JWT_SECRET` (HS256).
   * An RSA, EC or Ed25519 private JWK signs with its `alg` (default by key type) and is published at
   * `/.well-known/jwks.json`; a `Uint8Array` or `oct` JWK is an HMAC key and is never published.
   * @default HS256 with `JWT_SECRET`
   */
  signKey?: JWK | Uint8Array;
  /**
   * What a request whose bearer is a foreign JWT gets: one from an issuer this server does not know, which it
   * cannot verify. `'auto'` serves it as an anonymous caller when the server admits anonymous callers (unless
   * `publicAccess` lists no tool, no prompt and no resource), and otherwise answers 401 with `WWW-Authenticate`, so an MCP
   * client starts its OAuth flow. `'anonymous'` always serves it as an anonymous caller, and `'reject'` always
   * answers 401, as 1.x did. An anonymous caller is served exactly as a request without a token, or with a bearer
   * that is not a JWT: it never gets more than an anonymous caller. A JWT this server verifies is honored either
   * way. A JWT of its own that fails a check (signed with this server's key but for another resource, expired, or
   * naming another issuer; or naming this server as its issuer without verifying) is not foreign but invalid: 401
   * with `WWW-Authenticate` under every setting, as the MCP authorization spec requires (BC2-023).
   * @default 'auto'
   */
  foreignTokens?: 'auto' | 'reject' | 'anonymous';
  /**
   * Removed in 2.0 (BC2-157): an `initialize` that names the id of a session its client ended always gets a new
   * session, and the ended id stays refused. `frontmcp upgrade` removes the option.
   */
  reopenEndedSessions?: never;
  /**
   * The identity of a caller over stdio (`FrontMcpInstance.runStdio`), which presents no token.
   * @default none: stdio callers are anonymous
   */
  stdio?: StdioIdentityOptions;
  /** Local and remote mode only: there this server runs the token endpoint that redeems assertion grants. */
  assertionGrants?: never;
  /** Replaced by `auth.assertionGrants` in local and remote mode. */
  idJag?: never;
}

/**
 * Static mode — a fixed shared secret on every request (issue #544).
 * See `static.schema.ts` for the field-by-field contract.
 */
export interface StaticAuthOptionsInterface {
  mode: 'static';
  /** Accepted credentials. Compared in constant time over SHA-256 digests. */
  tokens: string[];
  /** Header carrying the credential. @default 'authorization' */
  header?: string;
  /** Scheme prefix stripped before comparing; `''` for a bare token. @default 'Bearer' */
  scheme?: string;
  /** Scopes granted to an accepted request. @default ['static'] */
  scopes?: string[];
  /** Realm reported in the WWW-Authenticate challenge. @default 'mcp' */
  realm?: string;
  publicAccess?: PublicAccessConfig;
  /**
   * The identity of a caller over stdio (`FrontMcpInstance.runStdio`), which presents no token.
   * @default none: stdio callers are anonymous
   */
  stdio?: StdioIdentityOptions;
  /** Local and remote mode only: there this server runs the token endpoint that redeems assertion grants. */
  assertionGrants?: never;
  /** Replaced by `auth.assertionGrants` in local and remote mode. */
  idJag?: never;
}

export interface TransparentAuthOptionsInterface {
  mode: 'transparent';
  /**
   * The provider's issuer identifier, spelled as its metadata's `issuer`. The protected resource metadata
   * names it in `authorization_servers` (RFC 9728, RFC 8414 §3.3), and a token's `iss` is checked against it
   * and `providerConfig.additionalIssuers` unless `providerConfig.verifyIssuer` is `false`.
   */
  provider: string;
  clientId?: string;
  clientSecret?: string;
  scopes?: string[];
  providerConfig?: ProviderConfig;
  expectedAudience?: string | string[];
  /**
   * Require the token to carry an `aud` claim that matches this resource. A token that carries an `aud` for another
   * service is refused either way.
   *
   * @default true — a token with no `aud` is refused. Set `false` for an identity provider that issues tokens
   * without one: such a token is then accepted, whichever service it was issued for, and the server warns at startup.
   */
  requireAudience?: boolean;
  /**
   * Check a token's `aud` against the host each request names when neither `expectedAudience`,
   * `FRONTMCP_PUBLIC_URL` nor `security.dnsRebindingProtection.allowedHosts` configures the audience, as 1.12 and
   * earlier did. The client chooses that host, so this is only for migrating; the server warns at startup while it
   * is set. Without it (and without those settings), a production server refuses tokens that carry an `aud`, and
   * any other accepts only its loopback address on `http.port`. Allowed hosts configure the audience only when they
   * name one host (loopback names aside): with several, a server without `expectedAudience`, `FRONTMCP_PUBLIC_URL`
   * or this option refuses to start (`TRANSPARENT_AUDIENCE_REQUIRED`), and with this option it accepts a token for
   * any of them.
   * @default false
   */
  audienceFromRequestHost?: boolean;
  /**
   * What the protected resource metadata (`/.well-known/oauth-protected-resource`) tells clients about signing in
   * at the provider, beside `authorization_servers`. Each field is published only when set.
   * @default nothing beyond the RFC 9728 fields
   */
  resourceMetadata?: TransparentResourceMetadataOptions;
  requiredScopes?: string[];
  /**
   * Decides who a verified token speaks for, where the provider marks machines in a way FrontMCP does not detect
   * (a Keycloak service account, say): it gets the token's claims and the detected principal, and returns the fields
   * to change (`{ kind: 'machine' }`) or `undefined`. It may be async. One that throws, or answers a principal that
   * is not one (an unknown kind, a non-string `clientId` or `grantType`, a non-finite `authTime`), leaves the detected
   * principal and logs a warning.
   * @default the detected principal: a machine for a client-credentials token (`gty`), an Entra app token
   *   (`idtyp: 'app'`) or a token whose `sub` is its client (`client_id`, `azp`, `cid`, `appid`), else a person
   */
  principal?: PrincipalResolver;
  /**
   * How to read the caller's tenant from a verified token: a claim name (a dot path such as `org.id`, or a namespaced
   * claim), or a function of the token's claims, which has no `email` that the token marks `email_verified: false`
   * (but for the token of an assertion grant). The tenant is `this.auth.user.tenantId`, the authorities'
   * `user.tenantId`, and part of the key of every per-user store: Remember's `user` scope, the cache plugin's caller,
   * `authProviders` `user` credentials, the secure store's `user` scope, `this.credentials`, the `userId` rate-limit
   * partition, session-scoped storage of a caller without a verified session, the owner of job and workflow runs and
   * runtime entries, tool approvals, persistent questions, event subscriptions, MCP 2026-07-28 tasks and persistent
   * (Durable Object) sessions. Without it those keys are unchanged. A webhook event subscription stored before the
   * server had it is ended (`terminated`) the first time it would be served, and its owner subscribes again.
   * @default no tenant
   */
  tenant?: TenantResolver;
  /**
   * With `tenant` set, refuse (401) a verified token whose tenant, as `tenant` reads it, resolves to nothing.
   * `false` serves such a caller without a tenant, as in 1.x.
   * @default true
   */
  tenantRequired?: boolean;
  /**
   * The tenants an issuer other than the server's own may place its users in: a list per issuer, or a function that
   * answers `true` for a tenant the issuer may name. Such a user's token names no tenant otherwise, neither for `tenant`
   * nor for `authorities.claimsMapping.tenantId`. A tenant is compared as `tenant` returns it. The other issuers are
   * `providerConfig.additionalIssuers`, any with `providerConfig.verifyIssuer: false` (`''` to a function, for a token
   * without an `iss`), and in local mode the providers that sign its users in. A function gets the issuer without a
   * trailing slash. The tenants an `id-jag` entry of `assertionGrants.issuers` names count for its issuer beside the
   * ones listed here; those of an entry `resolveIssuer` answers count for the tokens issued under it alone. An ID-JAG is
   * redeemed only for a tenant of its entry: this list adds none to them.
   * @default none: only the server's own issuer names tenants
   */
  issuerTenants?: IssuerTenants;
  allowAnonymous?: boolean;
  anonymousScopes?: string[];
  publicAccess?: PublicAccessConfig;
  /**
   * The identity of a caller over stdio (`FrontMcpInstance.runStdio`), which presents no token.
   * @default none: stdio callers are anonymous
   */
  stdio?: StdioIdentityOptions;
  /**
   * DPoP-bound access tokens (RFC 9449, SEP-1932): verify the `DPoP` proof of a request whose token is bound to a key.
   * @default none: a DPoP-bound token is refused
   */
  dpop?: DpopOptions;
  /** Local and remote mode only: there this server runs the token endpoint that redeems assertion grants. */
  assertionGrants?: never;
  /** Replaced by `auth.assertionGrants` in local and remote mode. */
  idJag?: never;
}

/** The sign-in details a transparent-mode server publishes in its protected resource metadata. */
export interface TransparentResourceMetadataOptions {
  /** Published as `client_id`: the client id to sign in with at the provider; `true` publishes `clientId`. */
  clientId?: string | true;
  /**
   * Published as `audience`: the audience to request tokens for; `true` publishes the one this server checks
   * (`expectedAudience`'s first entry that is not empty, else the server's address from `FRONTMCP_PUBLIC_URL` or an
   * allowed host).
   */
  audience?: string | true;
}

export interface LocalAuthOptionsInterface {
  mode: 'local';
  local?: LocalSigningConfig;
  tokenStorage?: TokenStorageConfig;
  /**
   * Backing for the general session-scoped secure-secret store (`this.secureStore`,
   * #470). Selects memory / sqlite / redis / a custom (e.g. OS-keychain) backend,
   * plus the namespace `scope`. Optional — omitting it defaults to an in-memory,
   * AES-256-GCM-encrypted, `user`-scoped store.
   *
   * @see SecureStoreConfig
   */
  secureStore?: SecureStoreConfig;
  allowDefaultPublic?: boolean;
  anonymousScopes?: string[];
  publicAccess?: PublicAccessConfig;
  consent?: ConsentConfig;
  federatedAuth?: FederatedAuthConfig;
  refresh?: TokenRefreshConfig;
  /**
   * Audiences whose tokens this server accepts: a token FrontMCP issued is
   * served only when its `aud` names one of them (RFC 8707 resource URIs),
   * checked in place of the URL the request arrived at. List every resource
   * URL clients use (the `resource` their tokens are issued for).
   *
   * @default this server's resource URL, taken from the request (`FRONTMCP_PUBLIC_URL` when set); a token that
   * does not name this server (its `frontmcp_server` claim) is refused too, unless the servers share `local.issuer`
   */
  expectedAudience?: string | string[];
  /**
   * Decides who a verified token speaks for, where the provider marks machines in a way FrontMCP does not detect
   * (a Keycloak service account, say): it gets the token's claims and the detected principal, and returns the fields
   * to change (`{ kind: 'machine' }`) or `undefined`. It may be async. One that throws, or answers a principal that
   * is not one (an unknown kind, a non-string `clientId` or `grantType`, a non-finite `authTime`), leaves the detected
   * principal and logs a warning.
   * @default the detected principal: a machine for a client-credentials token (`gty`), an Entra app token
   *   (`idtyp: 'app'`) or a token whose `sub` is its client (`client_id`, `azp`, `cid`, `appid`), else a person
   */
  principal?: PrincipalResolver;
  /**
   * How to read the caller's tenant from a verified token: a claim name (a dot path such as `org.id`, or a namespaced
   * claim), or a function of the token's claims, which has no `email` that the token marks `email_verified: false`
   * (but for the token of an assertion grant). The tenant is `this.auth.user.tenantId`, the authorities'
   * `user.tenantId`, and part of the key of every per-user store: Remember's `user` scope, the cache plugin's caller,
   * `authProviders` `user` credentials, the secure store's `user` scope, `this.credentials`, the `userId` rate-limit
   * partition, session-scoped storage of a caller without a verified session, the owner of job and workflow runs and
   * runtime entries, tool approvals, persistent questions, event subscriptions, MCP 2026-07-28 tasks and persistent
   * (Durable Object) sessions. Without it those keys are unchanged. A webhook event subscription stored before the
   * server had it is ended (`terminated`) the first time it would be served, and its owner subscribes again.
   * @default no tenant
   */
  tenant?: TenantResolver;
  /**
   * With `tenant` set, refuse (401) a verified token whose tenant, as `tenant` reads it, resolves to nothing.
   * `false` serves such a caller without a tenant, as in 1.x.
   * @default true
   */
  tenantRequired?: boolean;
  /**
   * The tenants an issuer other than the server's own may place its users in: a list per issuer, or a function that
   * answers `true` for a tenant the issuer may name. Such a user's token names no tenant otherwise, neither for `tenant`
   * nor for `authorities.claimsMapping.tenantId`. A tenant is compared as `tenant` returns it. The other issuers are
   * `providerConfig.additionalIssuers`, any with `providerConfig.verifyIssuer: false` (`''` to a function, for a token
   * without an `iss`), and in local mode the providers that sign its users in. A function gets the issuer without a
   * trailing slash. The tenants an `id-jag` entry of `assertionGrants.issuers` names count for its issuer beside the
   * ones listed here; those of an entry `resolveIssuer` answers count for the tokens issued under it alone. An ID-JAG is
   * redeemed only for a tenant of its entry: this list adds none to them.
   * @default none: only the server's own issuer names tenants
   */
  issuerTenants?: IssuerTenants;
  incrementalAuth?: IncrementalAuthConfig;
  /** The connect links of this server: open them only in a browser signed in as their user (default). */
  connect?: ConnectLinkConfig;
  /**
   * Require the OAuth client to be registered (DCR / pre-registered) or a CIMD
   * client-id URL before an authorization request is accepted, so its
   * redirect_uri can be validated (OAuth 2.1).
   *
   * @default true
   *
   * SECURITY: an unregistered client id has no redirect_uris to check, so
   * `false` lets anyone start a sign-in whose authorization code is delivered to
   * a redirect_uri of their choosing. Set `false` only for local development;
   * a `dcr.allowedRedirectUris` allowlist still applies to such clients.
   */
  requireRegisteredClients?: boolean;
  /**
   * Scopes this server may grant. A client that asks for any other scope at
   * `/oauth/authorize` gets a token without it (the token response's `scope`
   * says what was granted). Entries match exactly, or as a simple glob where
   * `*` matches any run of characters (`'tickets:*'`).
   *
   * @default ['openid', 'profile', 'email', 'offline_access']
   */
  allowedScopes?: string[];
  cimd?: CimdConfigInput;
  /**
   * Require an email at the `/oauth/callback` login step.
   *
   * When `true` (default) the callback rejects a non-incremental login that
   * carries no email — the historical behavior. Set to `false` for
   * single-operator local setups (e.g. Claude Code against `mode: 'local'`)
   * where a login should mint a code without prompting for an email; the
   * callback then derives a stable anonymous `sub` from
   * {@link LocalAuthOptionsInterface.anonymousSubject}. A custom `login.fields`
   * form has no email input unless it names a field `email`, so without
   * `authenticate` it needs one of the two.
   *
   * @default true
   */
  requireEmail?: boolean;
  /**
   * Stable subject identifier used to mint the authorization code when
   * {@link LocalAuthOptionsInterface.requireEmail} is `false` and no email is
   * provided. Defaults to `'local-operator'`. The same value always maps to
   * the same `sub`, so the single operator keeps a stable identity.
   *
   * @default 'local-operator'
   */
  anonymousSubject?: string;
  /**
   * Declarative customization of the built-in local login page (title,
   * subtitle, logo, extra fields, full HTML override, and subject strategy).
   * Optional — omitting it preserves the default email/name login form exactly.
   *
   * @see LoginConfig
   */
  login?: LoginConfig;
  /**
   * Custom verification step run at `/oauth/callback` before a token is minted.
   * Receives the submitted login fields and returns `{ ok: true, … }` to mint a
   * token (optionally with an explicit `sub` and custom `claims`) or
   * `{ ok: false, message }` to reject and re-render the login page.
   *
   * When set, the built-in email requirement (`requireEmail`) no longer applies.
   * Omitting it preserves the default email/anonymous login path exactly.
   *
   * @see AuthenticateFn
   */
  authenticate?: AuthenticateFn;
  /**
   * Upstream OAuth providers (GitHub, Slack, Jira, …) to orchestrate in local
   * mode. When declared, FrontMCP federates them at `/oauth/authorize`, refuses
   * to mint a JWT until the {@link FederatedAuthConfig.minProviders} threshold
   * (default 1) is met, stores each provider's tokens encrypted, and exposes
   * them to tools via `this.orchestration.getToken(id)`. Optional — omitting it
   * preserves the default single-operator local login exactly.
   *
   * @see UpstreamProviderOptions
   */
  providers?: UpstreamProviderOptions[];
  /**
   * Local Authorization Server Dynamic Client Registration control surface
   * (#462): gate `POST /oauth/register`, allowlist redirect URIs / client ids,
   * require an initial access token, and seed pre-registered trusted clients.
   * Optional — omitting it preserves today's behavior exactly (DCR on in dev,
   * off in production; no allowlist; no initial access token).
   *
   * @see LocalDcrConfig
   */
  dcr?: LocalDcrConfig;
  /**
   * Accept the `client_credentials` grant (RFC 6749 §4.4) at `/oauth/token`, for an agent acting for itself with no
   * user. Only a `dcr.clients` entry that lists `client_credentials` in its `grantTypes` and authenticates (a client
   * secret, or `private_key_jwt`) may use it. The token's subject is `client:<client id>`, which no
   * person signs in under, so it never shares a person's per-user state; it is a `machine` principal, carries the
   * client's `scope` at most, and comes without a refresh token. The token, and the work the client started, end once
   * the entry is gone, lacks the grant or a scope of the token, or authenticates with a key instead of a secret (or the
   * other way round).
   * @default false
   */
  clientCredentials?: boolean;
  /**
   * Custom authorization-UI slots (#469): a slot → relative `.tsx`/`.jsx` path
   * map. Each component replaces the built-in login / consent / incremental /
   * federated / error page. Relative paths resolve against THIS config file's
   * directory (captured automatically — no `fileURLToPath`); absolute paths pass
   * through. Scoped to THIS auth config, so each app under `splitByApp` gets its
   * own custom UI. When a slot is absent, the built-in HTML page is served
   * unchanged (the no-config default).
   *
   * @example
   * ```ts
   * auth: { mode: 'local', ui: { login: './auth/login.tsx' } }
   * ```
   * @see AuthUiMap
   */
  ui?: AuthUiMap;
  /**
   * Server handlers for custom auth-UI extras (#469): an extra name → handler
   * function map. Each handler accepts a validated field submission and returns
   * `{ ok, error?, addedItems?, sideEffects? }`; accepted items accumulate
   * server-side so `useAddedItems(name)` reflects them on re-render. Scoped to
   * THIS auth config (per-app under `splitByApp`).
   *
   * @example
   * ```ts
   * extras: { 'envs:add': async (input, ctx) => ({ ok: true, addedItems: [...] }) }
   * ```
   * @see AuthExtraHandler
   */
  extras?: AuthExtrasMap;
  /**
   * The identity of a caller over stdio (`FrontMcpInstance.runStdio`), which presents no token.
   * @default none: stdio callers are anonymous
   */
  stdio?: StdioIdentityOptions;
  /** JWT authorization grants `/oauth/token` redeems (RFC 7523), one entry per issuer and profile; unset, none. */
  assertionGrants?: AssertionGrantsOptions;
  /** How `private_key_jwt` clients sign their client assertions. See {@link ClientAssertionsConfig}. */
  clientAssertions?: ClientAssertionsConfig;
  /** Replaced by {@link LocalAuthOptionsInterface.assertionGrants}, with `profile: 'id-jag'` on each issuer. */
  idJag?: never;
  /**
   * DPoP-bound access tokens (RFC 9449, SEP-1932): verify the `DPoP` proof of a request whose token is bound to a key.
   * @default none: a DPoP-bound token is refused
   */
  dpop?: DpopOptions;
}

export interface RemoteAuthOptionsInterface {
  mode: 'remote';
  provider: string;
  clientId?: string;
  clientSecret?: string;
  scopes?: string[];
  providerConfig?: ProviderConfig;
  local?: LocalSigningConfig;
  tokenStorage?: TokenStorageConfig;
  /**
   * Backing for the general session-scoped secure-secret store (`this.secureStore`,
   * #470). See {@link SecureStoreConfig}. Optional — defaults to an in-memory,
   * AES-256-GCM-encrypted, `user`-scoped store.
   */
  secureStore?: SecureStoreConfig;
  allowDefaultPublic?: boolean;
  anonymousScopes?: string[];
  publicAccess?: PublicAccessConfig;
  consent?: ConsentConfig;
  federatedAuth?: FederatedAuthConfig;
  refresh?: TokenRefreshConfig;
  /**
   * Audiences whose tokens this server accepts, in place of the request's
   * resource URL. See {@link LocalAuthOptionsInterface.expectedAudience}.
   */
  expectedAudience?: string | string[];
  /** Decides who a verified token speaks for. See {@link LocalAuthOptionsInterface.principal}. */
  principal?: PrincipalResolver;
  /** How to read the caller's tenant from a verified token. See {@link LocalAuthOptionsInterface.tenant}. */
  tenant?: TenantResolver;
  /** With `tenant`, refuse a token whose tenant resolves to nothing (`false`: serve it). See {@link LocalAuthOptionsInterface.tenantRequired}. */
  tenantRequired?: boolean;
  /** The tenants an issuer other than the provider may name. See {@link LocalAuthOptionsInterface.issuerTenants}. */
  issuerTenants?: IssuerTenants;
  incrementalAuth?: IncrementalAuthConfig;
  /** The connect links of this server. See {@link LocalAuthOptionsInterface.connect}. */
  connect?: ConnectLinkConfig;
  /**
   * Require the OAuth client to be registered (DCR / pre-registered) or a CIMD
   * client-id URL before an authorization request is accepted (OAuth 2.1
   * exact redirect-uri matching). Defaults to `true`.
   * See {@link LocalAuthOptionsInterface.requireRegisteredClients}.
   */
  requireRegisteredClients?: boolean;
  /**
   * Scopes this server may grant in the tokens it issues. See
   * {@link LocalAuthOptionsInterface.allowedScopes}. Unrelated to `scopes`, which
   * are the scopes requested from the upstream provider.
   */
  allowedScopes?: string[];
  cimd?: CimdConfigInput;
  /**
   * Custom authorization-UI slots (#469), scoped to this auth config.
   * See {@link LocalAuthOptionsInterface.ui}.
   */
  ui?: AuthUiMap;
  /**
   * Server handlers for custom auth-UI extras (#469), scoped to this auth config.
   * See {@link LocalAuthOptionsInterface.extras}.
   */
  extras?: AuthExtrasMap;
  /**
   * The identity of a caller over stdio (`FrontMcpInstance.runStdio`), which presents no token.
   * @default none: stdio callers are anonymous
   */
  stdio?: StdioIdentityOptions;
  /** JWT authorization grants redeemed at `/oauth/token`. See {@link LocalAuthOptionsInterface.assertionGrants}. */
  assertionGrants?: AssertionGrantsOptions;
  /** How `private_key_jwt` clients sign their client assertions. See {@link ClientAssertionsConfig}. */
  clientAssertions?: ClientAssertionsConfig;
  /** Replaced by {@link LocalAuthOptionsInterface.assertionGrants}, with `profile: 'id-jag'` on each issuer. */
  idJag?: never;
  /**
   * DPoP-bound access tokens (RFC 9449, SEP-1932): verify the `DPoP` proof of a request whose token is bound to a key.
   * @default none: a DPoP-bound token is refused
   */
  dpop?: DpopOptions;
  /**
   * The registration policy of this server's `POST /oauth/register`, the endpoint MCP clients register with before
   * they are sent to the upstream provider: on in production with `enabled: true`, `allowedRedirectUris`,
   * `initialAccessToken`, pre-registered `clients`, `maxDynamicClients` and `rateLimit`. Unset, registration is on in
   * development only, for loopback redirect URIs. See {@link LocalDcrConfig}.
   */
  dcr?: LocalDcrConfig;
  /**
   * Accept the `client_credentials` grant beside the people of the provider. See
   * {@link LocalAuthOptionsInterface.clientCredentials}. Nothing the provider says makes one of them a machine.
   * @default false
   */
  clientCredentials?: boolean;
}

// ============================================
// UNIFIED AUTH OPTIONS INTERFACE
// ============================================

export type AuthOptionsInterface =
  | PublicAuthOptionsInterface
  | StaticAuthOptionsInterface
  | TransparentAuthOptionsInterface
  | LocalAuthOptionsInterface
  | RemoteAuthOptionsInterface;

export type LocalOrRemoteAuthOptionsInterface = LocalAuthOptionsInterface | RemoteAuthOptionsInterface;

export type AuthMode = 'public' | 'static' | 'transparent' | 'local' | 'remote';
