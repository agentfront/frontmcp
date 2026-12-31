/**
 * AuthProviders Vault - Core Type Definitions
 *
 * Types for credential management, provider configuration, and vault operations.
 * These are portable types that can be used across different implementations.
 */

import { internalZ as z } from '@frontmcp/lazy-zod';
import type { StorageAdapter, UpstashAdapterOptions } from '@frontmcp/utils';

import type { TokenStorageSqliteConfig } from '../options/interfaces';
import type { AuthorizationVault, Credential } from '../session';
import type { RedisConfig } from '../session/transport-session.types';
import { CREDENTIAL_CONNECTION_PATTERN } from './credential-connection';

// ============================================
// Credential Scope
// ============================================

/**
 * Credential scope determines caching and storage behavior.
 *
 * - `global`: Shared across all sessions and users. Stored with global key. Its factory gets no caller identity, and a
 *   request can refresh it only with `refreshableByCaller: true`.
 * - `user`: Scoped to a specific user. Persists across sessions for same user.
 * - `session`: Scoped to a specific session. Lost when session ends.
 */
export type CredentialScope = 'global' | 'user' | 'session';

export const credentialScopeSchema = z.enum(['global', 'user', 'session']);

// ============================================
// Loading Strategy
// ============================================

/**
 * Loading strategy determines when credentials are acquired.
 *
 * - `eager`: meant to load at session initialization. Not applied yet: an `eager` provider loads on first access,
 *   as a `lazy` one does.
 * - `lazy`: Load on first access (non-blocking init)
 */
export type LoadingStrategy = 'eager' | 'lazy';

export const loadingStrategySchema = z.enum(['eager', 'lazy']);

// ============================================
// Get Credential Options
// ============================================

/**
 * Options for credential retrieval
 */
export interface GetCredentialOptions {
  /** Force refresh even if cached and valid */
  forceRefresh?: boolean;
  /** Required scopes (for OAuth providers). Accepted but not applied yet: the factory is not given them. */
  scopes?: string[];
  /** Timeout for credential acquisition in ms. Accepted but not applied yet: acquisition is not cut short. */
  timeout?: number;
  /**
   * The caller's connection with the provider, on a provider with `connections: true`: one of several accounts, such as
   * `'work'` (1 to 64 letters, digits, `_` or `-`). Unset or `'default'`, the default connection.
   */
  connection?: string;
}

/** Which of the caller's connections with a provider a call is about (see {@link GetCredentialOptions.connection}). */
export interface CredentialConnectionOptions {
  connection?: string;
}

export const getCredentialOptionsSchema = z
  .object({
    forceRefresh: z.boolean().optional(),
    scopes: z.array(z.string()).optional(),
    timeout: z.number().positive().optional(),
    connection: z.string().optional(),
  })
  .strict();

// ============================================
// Resolved Credential
// ============================================

/**
 * Resolved credential with metadata
 */
export interface ResolvedCredential<T extends Credential = Credential> {
  /** The credential data */
  credential: T;
  /** Provider ID that provided this credential */
  providerId: string;
  /** When the credential was acquired (epoch ms) */
  acquiredAt: number;
  /** When the credential expires (epoch ms, if applicable) */
  expiresAt?: number;
  /** Whether the credential is currently valid */
  isValid: boolean;
  /** Scope the credential was resolved at */
  scope: CredentialScope;
  /** The named connection it is the caller's credential for; absent for the default connection */
  connection?: string;
}

// ============================================
// Credential Factory Context
// ============================================

/**
 * Context passed to credential factories and refresh functions. A `global` provider's credential is the server's, shared
 * by every caller, so its factory and refresh get only `vault`, `metadata` and, on refresh, `existingCredential`: the
 * caller's fields (`sessionId`, `userSub`, `userKey`, `userEmail`, `userName`, `appId`, `toolId`) are absent, and both
 * run outside every request.
 */
export interface CredentialFactoryContext {
  /** Current session ID; absent for a `global` provider */
  sessionId?: string;
  /** User subject identifier (from JWT sub claim); absent for a `global` provider */
  userSub?: string;
  /**
   * The caller's subject qualified by issuer and/or tenant, when `user`-scoped credentials are kept for that rather
   * than `userSub`: with `auth.tenant`, the caller's issuer, tenant and subject together; for a token from another
   * issuer than the server's own, its issuer and subject. Such credentials live under keys of their own (`q:user:`),
   * apart from every bare subject's.
   */
  userKey?: string;
  /** User email; absent for a `global` provider */
  userEmail?: string;
  /** User name; absent for a `global` provider */
  userName?: string;
  /** App ID requesting the credential; absent for a `global` provider */
  appId?: string;
  /** Tool ID requesting the credential (if available); absent for a `global` provider */
  toolId?: string;
  /** The named connection the credential is for, on a provider with `connections: true`; absent for the default one */
  connection?: string;
  /** Existing credential (for refresh operations) */
  existingCredential?: Credential;
  /** Authorization vault for storage operations */
  vault: AuthorizationVault;
  /** Custom metadata passed during provider registration */
  metadata?: Record<string, unknown>;
}

// ============================================
// Credential Factory
// ============================================

/**
 * Credential factory function type.
 * Called to acquire new credentials or refresh existing ones.
 */
export type CredentialFactory<T extends Credential = Credential> = (
  context: CredentialFactoryContext,
) => Promise<T | null>;

/**
 * Credential refresh function type.
 * Called specifically for credential rotation/refresh.
 */
export type CredentialRefreshFn<T extends Credential = Credential> = (
  context: CredentialFactoryContext & { existingCredential: T },
) => Promise<T | null>;

/**
 * Headers generator function type.
 * Converts a credential to HTTP headers.
 */
export type CredentialHeadersFn<T extends Credential = Credential> = (credential: T) => Record<string, string>;

/** Why a credential is revoked: `revoke()`, `revokeAll()`, or the vault's `deleteUser()`. */
export type CredentialRevokeReason = 'revoke' | 'revoke-all' | 'user-deleted';

/** What a provider's `onRevoke` is told beside the credential. */
export interface CredentialRevokeContext {
  provider: string;
  /** The named connection revoked; absent for the default one. */
  connection?: string;
  scope: CredentialScope;
  reason: CredentialRevokeReason;
  /** Whose credential it is. */
  caller: CredentialChangeCaller;
  /** The provider's `metadata`. */
  metadata?: Record<string, unknown>;
  /** Aborted when `onRevoke` runs longer than 10 seconds: pass it to `fetch()`. */
  signal: AbortSignal;
}

/**
 * Revokes a credential at its upstream provider, such as an OAuth server's RFC 7009 revocation endpoint, before
 * FrontMCP deletes its copy.
 */
export type CredentialRevokeFn<T extends Credential = Credential> = (
  credential: T,
  context: CredentialRevokeContext,
) => Promise<void>;

/** A credential to revoke upstream, as the vault asks for it. */
export interface CredentialRevokeRequest {
  provider: string;
  connection?: string;
  scope: CredentialScope;
  credential: Credential;
  caller: CredentialChangeCaller;
  reason: CredentialRevokeReason;
}

/** What runs the providers' `onRevoke` for the vault; it throws only for a provider with `strictRevoke`. */
export interface CredentialUpstreamRevoker {
  /** Whether the provider has `onRevoke`. */
  revokes(provider: string): boolean;
  /** Whether the provider has `strictRevoke`: a credential it cannot revoke upstream is then never deleted. */
  strict?(provider: string): boolean;
  revoke(request: CredentialRevokeRequest): Promise<void>;
}

/**
 * What the connect page of a `user` provider does with the value the user enters: the credential to keep for them, or
 * a message the page shows to ask again.
 */
export type CredentialConnectResult<T extends Credential = Credential> =
  { ok: true; credential: T } | { ok: false; message: string };

/**
 * A connect page for a `user` provider: a link, signed for one signed-in user and used once, to a page where they enter
 * the value `verify` turns into their credential.
 */
export interface CredentialConnectConfig<T extends Credential = Credential> {
  /** The label of the page's one field (default: the provider's name). */
  label?: string;
  /** Checks what the user entered, and returns the credential to keep for them. */
  verify: (input: { value: string; userSub: string; tenantId?: string }) => Promise<CredentialConnectResult<T>>;
}

// ============================================
// Credential Provider Config
// ============================================

/**
 * Configuration for registering a credential provider
 */
export interface CredentialProviderConfig<T extends Credential = Credential> {
  /** Unique provider name (e.g., 'github', 'openai', 'aws'); never holds `:` */
  name: string;

  /** Human-readable description */
  description?: string;

  /** Credential scope - determines storage and caching behavior */
  scope: CredentialScope;

  /** Loading strategy - when to acquire credentials */
  loading: LoadingStrategy;

  /**
   * Let a caller keep several credentials of this `user` or `session` provider, one per named connection, such as a
   * personal and a work account (default: false): `get(name, { connection: 'work' })`, and `set()`, `rotate()`,
   * `revoke()`, `headers()`, `this.fetch({ credentials: { provider, connection } })` and the connect page for each. The
   * default connection keeps the credential a call without `connection` reads. The factory, refresh and `onRevoke` are
   * told the `connection`. Not for a `global` provider, whose credential is the server's.
   */
  connections?: boolean;

  /** TTL in milliseconds for cached credentials (0 = no TTL, use credential expiry) */
  cacheTtl?: number;

  /**
   * How long a credential kept with `set()`, `rotate()` or a connect page is kept, in milliseconds, when it has no
   * `expiresAt`. Unset, it is kept until it is revoked; `cacheTtl` is for what the factory acquires.
   */
  storedTtl?: number;

  /**
   * Factory function to acquire credentials.
   * Called on first access, whatever `loading` says.
   */
  factory: CredentialFactory<T>;

  /**
   * Optional refresh function for credential rotation.
   * If not provided, factory is called on refresh.
   */
  refresh?: CredentialRefreshFn<T>;

  /**
   * Let a request refresh this `global` provider's credential, with `this.authProviders.refresh(name)` or
   * `get(name, { forceRefresh: true })`, replacing the value every caller shares (default: false). Unset, both throw
   * `CredentialChangeRefusedError` and the stored credential is unchanged; the factory still runs when the credential
   * is missing or expired. Not read for `user` and `session` providers, whose caller can always refresh their own.
   */
  refreshableByCaller?: boolean;

  /**
   * Optional headers generator from credential.
   * If not provided, uses default header generation logic.
   */
  toHeaders?: CredentialHeadersFn<T>;

  /**
   * Revoke the credential at its upstream provider (RFC 7009 for OAuth), on `revoke()`, `revokeAll()` and the vault's
   * `deleteUser()`. It runs first, before `authProvidersVault.source` and the vault delete their copies, and is given the
   * kept credential, expired or not; on `revoke()` and `revokeAll()`, one only the source keeps is taken from it. A
   * failure, or a run longer than 10 seconds, is logged without its message and reported as a `revoke-error` use, and
   * the credential is still deleted, unless `strictRevoke` is set. A credential set while it ran is not deleted: the
   * call throws, and calling again revokes that one too.
   */
  onRevoke?: CredentialRevokeFn<T>;

  /**
   * When `onRevoke` fails, or the vault keeps a credential none of its keys decrypts, keep every credential the call
   * would delete and throw the failure (`CredentialProviderFailedError`, stage `revoke`), so calling again retries
   * (default: false).
   */
  strictRevoke?: boolean;

  /**
   * The origins `this.fetch()` may send this provider's credential to: exact origins (`https://api.example.com`), or
   * every subdomain of a host (`https://*.example.com`). A request to any other origin is refused, and so is one to a
   * loopback, private or link-local address unless an entry names its exact origin. Unset, `this.fetch()` sends the
   * credential nowhere. The actions of `@frontmcp/plugin-skilled-openapi` that send it (`authProviders`) are held to
   * the origins listed here too; unset, they send it to the service of the bundle.
   */
  origins?: string[];

  /** Custom metadata to pass to factory */
  metadata?: Record<string, unknown>;

  /**
   * Required for this provider to be available (default: false). Accepted but not read yet: a tool's own
   * `authProviders: [{ name, required }]` is what refuses a call without the credential.
   */
  required?: boolean;

  /**
   * A connect page the caller can open when they have no credential: on a `user` provider, in every auth mode with a
   * signed-in user. A tool that lists the provider in `authProviders` answers with its link.
   */
  connect?: CredentialConnectConfig<T>;
}

export const credentialProviderConfigSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    scope: credentialScopeSchema,
    loading: loadingStrategySchema,
    connections: z.boolean().optional(),
    cacheTtl: z.number().nonnegative().optional(),
    storedTtl: z.number().positive().optional(),
    // Functions validated at runtime, not via Zod (Zod 4 compatibility)
    factory: z.any(),
    refresh: z.any().optional(),
    refreshableByCaller: z.boolean().optional(),
    toHeaders: z.any().optional(),
    onRevoke: z.any().optional(),
    strictRevoke: z.boolean().optional(),
    origins: z.array(z.string()).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    required: z.boolean().optional(),
    // Checked when the provider is registered
    connect: z.any().optional(),
  })
  .strict();

// ============================================
// Auth Provider Mapping (for Tool decorator)
// ============================================

/**
 * Auth provider mapping for tool metadata.
 * Used in @Tool({ authProviders: [...] }) decorator.
 */
export interface AuthProviderMapping {
  /** Provider name */
  name: string;
  /** Whether credential is required (default: true) */
  required?: boolean;
  /** Required scopes for OAuth providers */
  scopes?: string[];
  /** Alias to use when injecting (for multiple providers) */
  alias?: string;
  /** The caller's named connection the tool needs, on a provider with `connections: true` */
  connection?: string;
}

export const authProviderMappingSchema = z.union([
  z.string(),
  z
    .object({
      name: z.string().min(1),
      required: z.boolean().optional().default(true),
      scopes: z.array(z.string()).optional(),
      alias: z.string().optional(),
      connection: z.string().regex(CREDENTIAL_CONNECTION_PATTERN).optional(),
    })
    .strict(),
]);

// ============================================
// Cache Entry
// ============================================

/**
 * Internal cache entry structure
 */
export interface CredentialCacheEntry<T extends Credential = Credential> {
  /** The resolved credential */
  resolved: ResolvedCredential<T>;
  /** Cache insertion timestamp */
  cachedAt: number;
  /** Cache TTL in ms (0 = no TTL) */
  ttl: number;
}

// ============================================
// Vault Storage Key
// ============================================

/**
 * Vault storage key components
 */
export interface VaultStorageKey {
  /** Credential scope */
  scope: CredentialScope;
  /** Provider name */
  providerId: string;
  /** Session ID (for session scope) */
  sessionId?: string;
  /** User ID (for user scope) */
  userId?: string;
}

// ============================================
// Auth Providers Vault Options
// ============================================

/**
 * Where `authProvidersVault` keeps credentials, in any auth mode:
 *
 * - `'memory'` — this process only.
 * - `{ redis }`, `{ upstash }`, `{ sqlite }` — shared by every instance on that store, and kept across
 *   restarts.
 * - `{ adapter }` — a `StorageAdapter` you built, such as `@frontmcp/edge`'s Durable Object store. You connect and
 *   close it; the server connects it if needed and never closes it.
 */
export type AuthProvidersVaultStorage =
  | 'memory'
  | { redis: RedisConfig }
  | { upstash: UpstashAdapterOptions }
  | { sqlite: TokenStorageSqliteConfig }
  | { adapter: StorageAdapter };

/** Whose credential a {@link CredentialSource} is asked about. */
export interface CredentialSourceRequest {
  provider: string;
  /** The named connection, on a provider with `connections: true`; absent for the default one. */
  connection?: string;
  /** Set on a `delete()` of `revokeAll()` for a provider with `connections: true`: delete every connection of it. */
  allConnections?: true;
  scope: CredentialScope;
  /** The signed-in user; undefined for a caller who isn't signed in. */
  user?: CredentialPrincipal;
  /** The session `session` credentials are kept for. */
  sessionId: string;
}

/**
 * Where credentials live outside the vault: a connection platform (such as Nango) or a secret manager (such as
 * HashiCorp Vault, OpenBao or a cloud KMS). `this.authProviders.get()` asks it when the vault has no credential, before
 * the provider's factory, and keeps what it returns as a factory's credential is kept. The optional methods get the
 * caller's `set()`, `rotate()`, `revoke()` and `revokeAll()`, and the vault's `deleteUser()`, before the vault does.
 */
export interface CredentialSource {
  /**
   * The caller's credential for the provider, or null when the source has none. For a `global` provider, whose credential
   * every caller shares, it runs outside every request, and the request it gets still names the caller who needs it now.
   */
  get(request: CredentialSourceRequest): Promise<Credential | null>;
  /** Keep a credential the caller set or rotated. */
  set?(request: CredentialSourceRequest, credential: Credential): Promise<void>;
  /**
   * Delete the caller's credential for the provider. Without it, `revoke()` and `revokeAll()` are refused while `get()`
   * answers a live credential: for each connection of a provider with `connections: true` the vault lists.
   */
  delete?(request: CredentialSourceRequest): Promise<void>;
  /**
   * For a source that rotates its own credentials: delete the caller's credential for one connection only while the
   * source still keeps `expected`, the credential FrontMCP read from it and gave the provider's `onRevoke` (null when
   * it kept none), and answer whether it deleted. `expected` is a copy taken when it was read, and `onRevoke` gets another
   * copy of the same value: compare it by value (its token, or a version the source keeps in the credential), never by
   * reference. A member that can't be copied, such as a function, is in both as the source handed it out. A credential the source rotated in since, or failed to read, is kept:
   * `revoke()` and `revokeAll()` then throw, and calling again revokes it upstream too. With it, `onRevoke` is also
   * given the source's credential when it differs from the vault's copy. Used in place of `delete()` for a provider
   * with `onRevoke`, so `delete()` is still required; `revokeAll()` of such a provider with `connections: true` also
   * needs `listConnections()`.
   */
  deleteIf?(request: CredentialSourceRequest, expected: Credential | null): Promise<boolean>;
  /**
   * Delete every credential of a user. Without a `tenantId`, it is asked for each way to write a `principalIssuer`,
   * without and with a slash at its end, so also for a user it keeps nothing for: that is no error.
   */
  deleteUser?(user: CredentialPrincipal): Promise<void>;
  /**
   * The named connections the source keeps for the caller with a provider that has `connections: true` (`'work'`,
   * `'personal'`; not `'default'`). With it, `revokeAll()` and `deleteUser()` also revoke upstream (`onRevoke`) the
   * connections only the source keeps, which the vault does not list, and a source without `delete()` is checked for
   * each of them before `revokeAll()` goes ahead. Without it, only the connections the vault lists are. When it throws,
   * or `get()` for one of its connections does, `deleteUser()` fails before anything is deleted. A source with
   * `deleteUser()` is asked then only for a provider with `onRevoke`.
   */
  listConnections?(request: CredentialSourceListRequest): Promise<string[]>;
}

/** What `CredentialSource.listConnections()` is asked: the provider, the scope, and the caller. */
export type CredentialSourceListRequest = Omit<CredentialSourceRequest, 'connection' | 'allConnections'>;

/** A secret the vault encrypts credentials with; `kid` defaults to a hash of the key derived from the secret. */
export interface AuthProvidersVaultKey {
  kid?: string;
  secret: string;
}

/**
 * Configuration options for AuthProviders vault
 */
export interface AuthProvidersVaultOptions {
  /** Enable AuthProvidersVault (default: true if any providers registered) */
  enabled?: boolean;

  /**
   * Where credentials are kept, whatever the auth mode. When set, it is used in place of `auth.tokenStorage`, and
   * `useSharedStorage` is not read. Unset: `auth.tokenStorage` when it is Redis or SQLite, else memory.
   */
  storage?: AuthProvidersVaultStorage;

  /** Keep credentials, encrypted, in a Redis or SQLite `auth.tokenStorage` (default: true) */
  useSharedStorage?: boolean;

  /** Where credentials live outside the vault, asked before a provider's factory (see {@link CredentialSource}) */
  source?: CredentialSource;

  /** Prefix of every key the vault writes (default: `authproviders:<hash>:`, which names the server by its `info.name`) */
  namespace?: string;

  /** Default TTL for cached credentials in ms (default: 3600000 = 1 hour) */
  defaultCacheTtl?: number;

  /** Maximum credentials per session (default: 100) */
  maxCredentialsPerSession?: number;

  /** Credential providers to register */
  providers?: CredentialProviderConfig[];

  /**
   * The secrets credentials in a shared store are encrypted with, in place of `VAULT_SECRET` and
   * `VAULT_SECRET_PREVIOUS`: the first encrypts, and every one decrypts, so a credential written under an earlier
   * secret is still read, and encrypted again under the first. With neither, a production server with a shared store
   * refuses to start; `JWT_SECRET` is never used (BC2-025).
   */
  keys?: AuthProvidersVaultKey[];

  /**
   * Ask for a confirmation code on the connect pages of providers that declare `connect` (#1694). A client that
   * declared URL-mode elicitation shows the code with the page it opens (on a server with
   * `elicitation: { enabled: true }`), and the page takes a value only with it; a wrong code uses one of the link's
   * five attempts. It proves that the person on the page is the one their MCP client asked.
   *
   * Unset, the page asks for it where no signed-in browser binds the link: in `transparent` and `static` mode, and
   * with `auth.connect.requireSignedInBrowser: false`. There every link asks for the code. A client that shows forms
   * but not URL elicitation is shown the code in a form first, and the model then gets the link (#1849); any other
   * client, a decline, a task and a server without elicitation get no link. `false` turns the code off there, with a
   * startup warning: whoever opens an unused link then connects a credential for its user.
   *
   * `true` also asks for it where links are bound to a signed-in browser. There the elicitation opens its own link, and
   * the link given to the model in an `isError` result asks for no code, also when a client with URL-mode elicitation
   * is asked nothing (a 2026-07-28 retry that carries its answer, a task).
   * @default `true` where no signed-in browser binds the links, else `false`
   */
  confirmationCode?: boolean;

  /**
   * Keep credential values out of tool results (#1673). A value `this.authProviders.get()`, `headers()`, `refresh()` or
   * `this.fetch({ credentials: { provider } })` resolved during a request is replaced with `[REDACTED]` wherever the
   * tool's result carries it (`content` text, `structuredContent`, `_meta`) and in the message of the error it throws,
   * and the server logs one warning per request naming the provider, never the value. Values shorter than 8
   * characters are not looked for. `false` sends results as the tool built them.
   * @default true
   */
  redactToolResults?: boolean;

  /**
   * Write a `credential.audit` log line, at info level, for each change to a caller's credentials and each use of one
   * (#1672): its type, providers, outcome and reason, the caller's issuer, subject, session and tenant, and the time.
   * Never a credential value. `true` hashes the issuer, subject and session ids; `{ identifiers: 'clear' }` logs them
   * as they are.
   * @default false
   */
  audit?: boolean | CredentialAuditOptions;

  /**
   * `revokeAll()` and `deleteUser()` find a caller's credentials through an index the vault keeps per caller, and
   * through the registered providers' names. `true` also lists the store's keys by pattern, as 1.x did, to find
   * credentials kept before the index of providers no longer registered; it is slow on a large Redis. A store without
   * sets (a custom adapter, Cloudflare KV, the file system) is always listed by pattern.
   * @default false
   */
  legacyKeyScan?: boolean;

  /**
   * What `this.authProviders.get()`, `headers()`, `refresh()` and `has()` do when the store that keeps credentials
   * can't be read or written (#1676). `'reacquire'` logs the error and goes on as if nothing were kept: the provider's
   * factory runs again, and a credential that can't be stored is still used. `'fail'` fails the call with
   * `CredentialStoreUnavailableError` (503, retryable), which names the provider and the store, never the store's error:
   * on a read error the factory never runs, and a credential that can't be stored is not handed out. In either mode, an
   * `authProvidersVault.source` error fails the call, and so does a store error in `set()`, `rotate()`, `revoke()` and
   * `revokeAll()`.
   * @default 'reacquire'
   */
  onStoreError?: 'reacquire' | 'fail';
}

/** `authProvidersVault.audit` in full. */
export interface CredentialAuditOptions {
  /**
   * How the caller's issuer, subject and session ids are logged: `hashed`, as HMAC-SHA-256 under a key derived from the
   * vault secret (`keys[0]`, else `VAULT_SECRET`, else a random key of the process), or `clear`.
   * @default 'hashed'
   */
  identifiers?: 'hashed' | 'clear';
}

export const authProvidersVaultOptionsSchema = z
  .object({
    enabled: z.boolean().optional(),
    // Checked in full when the vault connects it, so a server without authProvidersVault never loads that check
    storage: z.custom<AuthProvidersVaultStorage>().optional(),
    useSharedStorage: z.boolean().optional().default(true),
    // Checked when the vault starts, so a server without authProvidersVault never loads that check
    source: z.custom<CredentialSource>().optional(),
    namespace: z.string().optional(),
    defaultCacheTtl: z.number().nonnegative().optional().default(3600000),
    maxCredentialsPerSession: z.number().positive().optional().default(100),
    providers: z.array(credentialProviderConfigSchema).optional(),
    keys: z
      .array(z.object({ kid: z.string().min(1).optional(), secret: z.string().min(1) }).strict())
      .min(1)
      .optional(),
    confirmationCode: z.boolean().optional(),
    redactToolResults: z.boolean().optional(),
    audit: z
      .union([z.boolean(), z.object({ identifiers: z.enum(['hashed', 'clear']).optional() }).strict()])
      .optional(),
    legacyKeyScan: z.boolean().optional(),
    onStoreError: z.enum(['reacquire', 'fail']).optional(),
  })
  .strict();

// ============================================
// Credential changes
// ============================================

/** A signed-in user, as their credentials are kept: the subject, with the issuer and tenant of their token. */
export interface CredentialPrincipal {
  /** The user's subject (`sub`). */
  sub: string;
  /** The issuer (`iss`) of the user's token. */
  issuer?: string;
  /** The user's tenant, on a server with `auth.tenant`. */
  tenantId?: string;
  /**
   * The issuer of a token from another issuer than the server's own (`additionalIssuers`, `verifyIssuer: false`), `''`
   * for a token without an `iss`: such a subject names a user only together with it, so their credentials are kept
   * under both.
   */
  principalIssuer?: string;
}

/** Whose credentials a change is about. */
export interface CredentialChangeCaller {
  /** The signed-in user; undefined for a caller who isn't signed in. */
  user?: CredentialPrincipal;
  /** The session the server verified for the request that made the change, if any. */
  sessionId?: string;
}

/**
 * - `set`: a credential was kept for the caller with `set()`.
 * - `rotated`: the caller's credential was replaced with `rotate()`.
 * - `revoked`: the caller's credentials were deleted with `revoke()` or `revokeAll()`.
 * - `user-deleted`: every `user` credential of a user was deleted with `deleteUser()`.
 */
export type CredentialChangeType = 'set' | 'rotated' | 'revoked' | 'user-deleted';

/** A change to a caller's kept credentials. It names the providers, never a credential. */
export interface CredentialChangeEvent {
  type: CredentialChangeType;
  /** The providers whose credential changed: every connection of each, unless `connection` names one. */
  providers: string[];
  /** The named connection of a change to one provider's credential for it. */
  connection?: string;
  caller: CredentialChangeCaller;
  /** When it changed, in epoch milliseconds. */
  at: number;
}

/** Told of each change to a caller's kept credentials; the change waits for it to finish. */
export type CredentialChangeListener = (event: CredentialChangeEvent) => void | Promise<void>;

/**
 * - `acquired`: a provider's factory gave the caller a credential.
 * - `source-hit`: `authProvidersVault.source` gave the caller's credential.
 * - `refreshed`: a provider's refresh gave the caller a new credential.
 * - `factory-error`: a provider's factory or refresh, or the source, threw; `reason` is the stage.
 * - `connect-used`: a connect page kept the credential its user entered.
 * - `connect-refused`: a connect page refused to open or to take a value; `reason` says why.
 * - `revoke-error`: a provider's `onRevoke` failed; `reason` is why it was revoked (`revoke`, `revoke-all`,
 *   `user-deleted`).
 * - `store-error`: with `onStoreError: 'fail'`, the credential store could not be read or written; `reason` is `read`
 *   or `write`.
 */
export type CredentialUseType =
  | 'acquired'
  | 'source-hit'
  | 'refreshed'
  | 'factory-error'
  | 'connect-used'
  | 'connect-refused'
  | 'revoke-error'
  | 'store-error';

/**
 * Why a connect page refused: `signed_in_browser_required` (a browser that didn't sign in as the link's user), the
 * link was `used`, `exhausted` or `expired`, `confirmation_code_mismatch`, `value_rejected` (by `connect.verify`), or
 * `no_connect_page`.
 */
export type ConnectRefusalReason =
  | 'signed_in_browser_required'
  | 'used'
  | 'exhausted'
  | 'expired'
  | 'confirmation_code_mismatch'
  | 'value_rejected'
  | 'no_connect_page';

/** A use of a caller's credential. It names the providers, never a credential. */
export interface CredentialUseEvent {
  type: CredentialUseType;
  providers: string[];
  /** The named connection of a use of one provider's credential for it. */
  connection?: string;
  /** The caller; for a connect page, the user its link was made for. */
  caller: CredentialChangeCaller;
  /** When it happened, in epoch milliseconds. */
  at: number;
  /**
   * The stage of a `factory-error` (`factory`, `refresh` or `source`), the {@link ConnectRefusalReason}, the
   * {@link CredentialRevokeReason} of a `revoke-error`, or the `read` or `write` of a `store-error`.
   */
  reason?: string;
  /** The error ID of a `factory-error`, `revoke-error` or `store-error`, as the client and the error log show it. */
  errorId?: string;
}

/** Told of each use of a caller's credential; the use does not wait for it. */
export type CredentialUseListener = (event: CredentialUseEvent) => void;

// ============================================
// Events
// ============================================

/**
 * Credential event types
 */
export type CredentialEventType = 'acquired' | 'refreshed' | 'invalidated' | 'expired' | 'error';

/**
 * Credential event payload
 */
export interface CredentialEvent {
  type: CredentialEventType;
  providerId: string;
  scope: CredentialScope;
  sessionId?: string;
  userId?: string;
  timestamp: number;
  error?: Error;
}
