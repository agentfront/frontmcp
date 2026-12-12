/**
 * AuthProvidersAccessor - Interface for accessing auth provider credentials
 *
 * This interface provides the runtime API for tools to access credentials
 * from registered auth providers. It supports:
 * - Credential retrieval by provider name
 * - Lazy loading with session-scoped caching
 * - Automatic token refresh for OAuth providers
 * - Headers generation for HTTP requests
 * - Several connections per provider (`connections: true`): each method that takes `{ connection }` reads or changes
 *   the caller's credential for that connection, such as `'work'`; without it, the default connection
 */

import { Token } from '@frontmcp/di';

import type { Credential } from '../session';
import type { CredentialConnectionOptions, GetCredentialOptions, ResolvedCredential } from './auth-providers.types';

/**
 * AuthProvidersAccessor - Runtime accessor for auth providers in tool contexts.
 *
 * Available in tool execution via `this.authProviders`:
 * ```typescript
 * @Tool({ name: 'my_tool' })
 * class MyTool extends ToolContext {
 *   async execute(input: Input) {
 *     const github = await this.authProviders.get('github');
 *     const headers = await this.authProviders.headers('github');
 *   }
 * }
 * ```
 */
export interface AuthProvidersAccessor {
  /**
   * Get a credential by provider name. Prefer `this.fetch(url, { credentials: { provider } })` or
   * {@link AuthProvidersAccessor.headers}, which keep the value out of your code.
   *
   * The credential reads as it is, but `JSON.stringify()` and `util.inspect()` show its secret members as `[REDACTED]`;
   * a spread (`{ ...resolved.credential }`) is a plain copy. Unless `authProvidersVault.redactToolResults` is `false`,
   * its values are also replaced with `[REDACTED]` in the tool's result and error, with a warning (BC2-072).
   *
   * @param providerName - Registered provider name (e.g., 'github', 'google')
   * @param options - Retrieval options: `forceRefresh`, and `connection` on a provider with `connections: true`.
   *   `scopes` and `timeout` are accepted but not applied yet
   * @returns Resolved credential or null if not available
   * @throws AuthInvalidInputError for a `connection` that is not 1 to 64 letters, digits, `_` or `-`
   * @throws CredentialChangeRefusedError for a named `connection` of a provider without `connections: true`
   * @throws CredentialChangeRefusedError with `forceRefresh` on a `global` provider without `refreshableByCaller: true`
   * @throws CredentialProviderFailedError when the provider's factory or `authProvidersVault.source` throws: a fixed
   *   message with an error ID; the original's message is logged only at debug level (BC2-073)
   * @throws CredentialStoreUnavailableError with `authProvidersVault.onStoreError: 'fail'`, when the credential store
   *   can't be read (the factory doesn't run) or can't keep what the factory gave (it isn't handed out)
   *
   * @example
   * ```typescript
   * const cred = await this.authProviders.get('github');
   * if (cred?.credential.type === 'oauth') {
   *   const token = cred.credential.accessToken;
   * }
   * ```
   *
   * @example Force refresh
   * ```typescript
   * const cred = await this.authProviders.get('github', { forceRefresh: true });
   * ```
   *
   * @example The caller's work account, on a provider with `connections: true`
   * ```typescript
   * const work = await this.authProviders.get('github', { connection: 'work' });
   * ```
   */
  get<T extends Credential = Credential>(
    providerName: string,
    options?: GetCredentialOptions,
  ): Promise<ResolvedCredential<T> | null>;

  /**
   * Get multiple credentials by provider names.
   * Executes all retrievals in parallel for efficiency.
   *
   * @param providerNames - Array of provider names
   * @param options - Retrieval options applied to all providers
   * @returns Map of provider name to resolved credential (null if not available)
   *
   * @example
   * ```typescript
   * const creds = await this.authProviders.getMany(['github', 'jira']);
   * const github = creds.get('github');
   * const jira = creds.get('jira');
   * ```
   */
  getMany(providerNames: string[], options?: GetCredentialOptions): Promise<Map<string, ResolvedCredential | null>>;

  /**
   * Get headers for a provider (convenience method).
   * Automatically handles different credential types:
   * - OAuth/Bearer: `Authorization: Bearer <token>`
   * - API Key: Uses configured header name
   * - Basic: `Authorization: Basic <base64>`
   *
   * @param providerName - Provider name
   * @param options - `connection`, as {@link AuthProvidersAccessor.get} takes it
   * @returns Headers record or empty object if not available
   *
   * @example
   * ```typescript
   * const headers = await this.authProviders.headers('github');
   * const response = await fetch(url, { headers });
   * ```
   */
  headers(providerName: string, options?: CredentialConnectionOptions): Promise<Record<string, string>>;

  /**
   * Get headers for multiple providers merged into a single object.
   * Later providers override earlier ones if headers conflict.
   *
   * @param providerNames - Array of provider names
   * @returns Merged headers from all providers
   */
  headersMany(providerNames: string[]): Promise<Record<string, string>>;

  /**
   * Force refresh a credential (for OAuth token refresh).
   * Uses the provider's refresh function if available, otherwise calls factory.
   *
   * @param providerName - Provider name to refresh
   * @param options - `connection`, as {@link AuthProvidersAccessor.get} takes it
   * @returns New credential, or null if the refresh failed (logged without its message above debug level, BC2-073)
   * @throws CredentialStoreUnavailableError with `authProvidersVault.onStoreError: 'fail'`, when the store fails
   * @throws CredentialChangeRefusedError for a `global` provider without `refreshableByCaller: true`: its credential is
   *   shared by every caller, so the stored value is left unchanged
   *
   * @example
   * ```typescript
   * // On 401 response, try refreshing
   * if (response.status === 401) {
   *   const newCred = await this.authProviders.refresh('github');
   *   if (newCred) {
   *     // Retry request with new credential
   *   }
   * }
   * ```
   */
  refresh(providerName: string, options?: CredentialConnectionOptions): Promise<ResolvedCredential | null>;

  /**
   * Check if a provider credential is available and valid.
   * Does not trigger credential loading.
   *
   * @param providerName - Provider name
   * @param options - `connection`, as {@link AuthProvidersAccessor.get} takes it
   * @returns true if credential exists in cache/vault and is valid
   * @throws CredentialStoreUnavailableError with `authProvidersVault.onStoreError: 'fail'`, when the store can't be read
   */
  has(providerName: string, options?: CredentialConnectionOptions): Promise<boolean>;

  /**
   * Check if a provider is registered (regardless of credential availability).
   *
   * @param providerName - Provider name
   * @returns true if provider is registered
   */
  isRegistered(providerName: string): boolean;

  /**
   * Invalidate cached credential (triggers reload on next access).
   * Does not remove from persistent vault storage.
   *
   * @param providerName - Provider name to invalidate
   * @param options - `connection`, as {@link AuthProvidersAccessor.get} takes it
   */
  invalidate(providerName: string, options?: CredentialConnectionOptions): void;

  /**
   * Invalidate all cached credentials for this session.
   */
  invalidateAll(): void;

  /**
   * List all registered provider names.
   */
  listProviders(): string[];

  /**
   * List all available credentials (loaded in cache or vault).
   */
  listAvailable(): Promise<string[]>;

  /**
   * Keep a credential for the caller, in place of the one kept for them: a `user` provider's for the signed-in user,
   * a `session` provider's for the verified session. Every instance on a shared `authProvidersVault.storage` sees it,
   * and the server reports a `set` change.
   *
   * @throws CredentialChangeRefusedError for an unknown or `global` provider, a `user` provider and a caller who isn't
   *   signed in, or a `session` provider and a caller without a verified session
   *
   * @example
   * ```typescript
   * await this.authProviders.set('crm', { type: 'api_key', key: input.apiKey, headerName: 'X-Api-Key' });
   * await this.authProviders.set('crm', workCredential, { connection: 'work' });
   * ```
   */
  set(providerName: string, credential: Credential, options?: CredentialConnectionOptions): Promise<void>;

  /**
   * Replace the caller's credential, as {@link AuthProvidersAccessor.set} does, and report a `rotated` change.
   */
  rotate(providerName: string, credential: Credential, options?: CredentialConnectionOptions): Promise<void>;

  /**
   * Delete the caller's kept credential for a provider, on every instance that shares the store, and report a
   * `revoked` change. The provider's `onRevoke` revokes it upstream first. The next `get()` runs the factory again.
   * With `{ connection }`, only that connection's credential: the caller's other connections stay.
   *
   * @throws CredentialChangeRefusedError as {@link AuthProvidersAccessor.set} does
   * @throws CredentialProviderFailedError when `authProvidersVault.source` fails to delete it, or the `onRevoke` of a
   *   provider with `strictRevoke` fails (then nothing is deleted)
   */
  revoke(providerName: string, options?: CredentialConnectionOptions): Promise<void>;

  /**
   * Delete every `user` and `session` credential kept for the caller, every connection of each, and report a `revoked`
   * change. `global`
   * credentials stay. Each provider's `onRevoke` revokes its credential upstream first; when one with `strictRevoke`
   * fails, nothing is deleted and the failure is thrown. The credentials are found through the vault's index.
   *
   * @returns The providers whose credential was deleted
   */
  revokeAll(): Promise<string[]>;
}

/**
 * The 1.15 type of `this.authProviders`, an alias of {@link AuthProvidersAccessor} since 2.0 (BC2-009).
 *
 * @deprecated Use `AuthProvidersAccessor`, which has `set()`, `rotate()`, `revoke()` and `revokeAll()` in 2.0. Kept
 * in 2.0 because BC2-009 told 1.15 code to type accessors as this alias to prepare; it goes in 3.0.
 */
export type AuthProvidersLifecycleAccessor = AuthProvidersAccessor;

/** An accessor that can say which origins a provider's credential may go to (`origins`), if it lists any. */
export interface CredentialOriginsSource {
  originsOf(providerName: string): readonly string[] | undefined;
}

/**
 * DI Token for AuthProvidersAccessor
 *
 * Used to resolve the accessor in tool contexts:
 * ```typescript
 * const accessor = this.get(AUTH_PROVIDERS_ACCESSOR);
 * ```
 */
export const AUTH_PROVIDERS_ACCESSOR = Symbol.for('frontmcp:AUTH_PROVIDERS_ACCESSOR') as Token<AuthProvidersAccessor>;
