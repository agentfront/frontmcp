/**
 * AuthProvidersAccessorImpl - Implementation of AuthProvidersAccessor
 *
 * Provides runtime access to credential providers in tool contexts.
 * Handles caching, vault storage, lazy loading, and credential refresh.
 */

import { base64Encode } from '@frontmcp/utils';

import type { AuthLogger } from '../common/auth-logger.interface';
import { CredentialChangeRefusedError, CredentialStorageError } from '../errors/auth-internal.errors';
import { credentialSchema, type Credential } from '../session';
import { qualifiedUser, type UserStoreOwner } from '../utils/user-store-owner';
import type { AuthProvidersLifecycleAccessor, CredentialOriginsSource } from './auth-providers.accessor';
import type { AuthProvidersRegistry, NormalizedProviderConfig } from './auth-providers.registry';
import type {
  CredentialChangeCaller,
  CredentialFactoryContext,
  CredentialScope,
  CredentialSource,
  CredentialSourceRequest,
  GetCredentialOptions,
  ResolvedCredential,
} from './auth-providers.types';
import { UNIDENTIFIED_SESSION_PREFIX, type AuthProvidersVault } from './auth-providers.vault';
import type { CredentialCache } from './credential-cache';
import { extractCredentialExpiry } from './credential-helpers';
import type { LazyCredentialLoader } from './credential-loaders/lazy-loader';

/** A credential the source deleting failed for, with the error. */
interface SourceDeleteFailure {
  provider: string;
  error: unknown;
}

/** The changes running per caller, on each vault: a change waits for the caller's earlier ones. */
const changeQueuesOfVaults = new WeakMap<object, Map<string, Promise<void>>>();

/** Whether a credential the source answered is one to use: present and not expired. */
function isLive(credential: Credential | null | undefined): credential is Credential {
  if (!credential) return false;
  const expiresAt = extractCredentialExpiry(credential);
  return expiresAt === undefined || Date.now() < expiresAt;
}

/**
 * AuthProvidersAccessorImpl - Runtime implementation
 */
export class AuthProvidersAccessorImpl implements AuthProvidersLifecycleAccessor, CredentialOriginsSource {
  constructor(
    private readonly registry: AuthProvidersRegistry,
    private readonly vault: AuthProvidersVault,
    private readonly cache: CredentialCache,
    private readonly loader: LazyCredentialLoader,
    private readonly context: CredentialFactoryContext,
    private readonly logger?: AuthLogger,
    /** Whose credentials `set()`, `rotate()`, `revoke()` and `revokeAll()` report changing. */
    private readonly caller: CredentialChangeCaller = {},
    /** Where credentials live outside the vault, asked before the factory. */
    private readonly source?: CredentialSource,
  ) {}

  async get<T extends Credential = Credential>(
    providerName: string,
    options?: GetCredentialOptions,
  ): Promise<ResolvedCredential<T> | null> {
    // 1. Check if provider is registered
    const config = this.registry.get<T>(providerName);
    if (!config) {
      this.logger?.debug(`Provider "${providerName}" is not registered`);
      return null;
    }

    // 2. Check cache (unless force refresh)
    if (!options?.forceRefresh) {
      const cached = this.cache.get<T>(providerName);
      if (cached && this.isValid(cached)) {
        this.logger?.debug(`Cache hit for "${providerName}"`);
        return cached;
      }
    }

    // 3. Try vault storage
    if (!options?.forceRefresh) {
      const fromVault = await this.loadFromVault<T>(providerName, config);
      if (fromVault && this.isValid(fromVault)) {
        this.cache.set(providerName, fromVault, config.cacheTtl);
        this.logger?.debug(`Vault hit for "${providerName}"`);
        return fromVault;
      }
    }

    // 4. Ask the credential source, then load via factory
    const mark = await this.changeMarkOf(config);
    const loaded =
      (await this.loadFromSource<T>(providerName, config)) ?? (await this.loader.load(config, this.context));
    if (!loaded) {
      return null;
    }

    // 5. Store in vault and cache
    return this.keepLoaded(providerName, config, loaded as ResolvedCredential<T>, mark);
  }

  async getMany(
    providerNames: string[],
    options?: GetCredentialOptions,
  ): Promise<Map<string, ResolvedCredential | null>> {
    const results = new Map<string, ResolvedCredential | null>();

    // Load all in parallel
    const promises = providerNames.map(async (name) => {
      const result = await this.get(name, options);
      return { name, result };
    });

    const settled = await Promise.allSettled(promises);

    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') {
        results.set(outcome.value.name, outcome.value.result);
      } else {
        // Find the provider name from the error context if possible
        this.logger?.warn('Failed to load credential:', outcome.reason);
      }
    }

    return results;
  }

  async headers(providerName: string): Promise<Record<string, string>> {
    const resolved = await this.get(providerName);
    if (!resolved) {
      return {};
    }

    const config = this.registry.get(providerName);
    if (config?.toHeaders) {
      return config.toHeaders(resolved.credential);
    }

    return this.defaultHeaders(resolved.credential);
  }

  async headersMany(providerNames: string[]): Promise<Record<string, string>> {
    const allHeaders: Record<string, string> = {};

    for (const name of providerNames) {
      const headers = await this.headers(name);
      Object.assign(allHeaders, headers);
    }

    return allHeaders;
  }

  async refresh(providerName: string): Promise<ResolvedCredential | null> {
    const config = this.registry.get(providerName);
    if (!config) {
      this.logger?.debug(`Cannot refresh: provider "${providerName}" not registered`);
      return null;
    }

    // Get existing credential for refresh context
    const existing = this.cache.get(providerName);
    const existingCredential = existing?.credential;

    try {
      const mark = await this.changeMarkOf(config);
      const refreshed = await this.loader.refresh(config, {
        ...this.context,
        existingCredential: existingCredential as Credential,
      });

      if (!refreshed) {
        return null;
      }

      // Update vault and cache
      return await this.keepLoaded(providerName, config, refreshed, mark);
    } catch (error) {
      this.logger?.warn(`Failed to refresh credential "${providerName}":`, error);
      return null;
    }
  }

  async has(providerName: string): Promise<boolean> {
    // Check cache first, but validate the entry
    const cached = this.cache.get(providerName);
    if (cached) {
      if (this.isValid(cached)) {
        return true;
      }
      // Cached credential is invalid/expired, remove it
      this.cache.invalidate(providerName);
    }

    // Check vault
    const config = this.registry.get(providerName);
    if (!config) {
      return false;
    }

    const fromVault = await this.loadFromVault(providerName, config);
    return fromVault !== null && this.isValid(fromVault);
  }

  isRegistered(providerName: string): boolean {
    return this.registry.has(providerName);
  }

  invalidate(providerName: string): void {
    this.cache.invalidate(providerName);
    this.logger?.debug(`Invalidated cache for "${providerName}"`);
  }

  invalidateAll(): void {
    this.cache.invalidateAll();
    this.logger?.debug('Invalidated all cached credentials');
  }

  async set(providerName: string, credential: Credential): Promise<void> {
    await this.oneChangeAtATime(() => this.replace(providerName, credential, 'set'));
  }

  async rotate(providerName: string, credential: Credential): Promise<void> {
    await this.oneChangeAtATime(() => this.replace(providerName, credential, 'rotated'));
  }

  async revoke(providerName: string): Promise<void> {
    const config = this.changeableProvider(providerName, 'revoke');
    await this.oneChangeAtATime(async () => {
      await this.deleteFromSource([this.sourceRequest(providerName, config.scope)], 'revoke');
      this.cache.invalidate(providerName);
      await this.vault.revokeCredential(this.context.sessionId, providerName, config.scope, this.userId, this.caller);
    });
  }

  async revokeAll(): Promise<string[]> {
    const requests = this.registry.getNames().flatMap((name) => {
      const scope = this.registry.get(name)?.scope;
      return scope === 'session' || (scope === 'user' && this.userId) ? [this.sourceRequest(name, scope)] : [];
    });
    return this.oneChangeAtATime(async () => {
      const failures = await this.deleteFromSource(requests, 'revoke');
      if (failures.length > 0) {
        const all = [...failures, ...(await this.revokeDeletedFromSource(requests, failures))];
        throw all.length === 1
          ? all[0].error
          : new AggregateError(
              all.map(({ error }) => error),
              `revokeAll() could not revoke the credentials of ${all.map(({ provider }) => `"${provider}"`).join(', ')}`,
            );
      }
      this.cache.invalidateAll();
      return this.vault.revokeAllCredentials(this.context.sessionId, this.userId, this.caller);
    });
  }

  originsOf(providerName: string): readonly string[] | undefined {
    return this.registry.get(providerName)?.origins;
  }

  listProviders(): string[] {
    return this.registry.getNames();
  }

  async listAvailable(): Promise<string[]> {
    const available: string[] = [];

    for (const name of this.registry.getNames()) {
      if (await this.has(name)) {
        available.push(name);
      }
    }

    return available;
  }

  private async replace(providerName: string, credential: Credential, type: 'set' | 'rotated'): Promise<void> {
    const config = this.changeableProvider(providerName, type === 'set' ? 'set' : 'rotate');
    if (!credentialSchema.safeParse(credential).success) {
      throw new CredentialChangeRefusedError(
        providerName,
        type === 'set' ? 'set' : 'rotate',
        'it is not a credential of a known type',
      );
    }
    // The vault first: reads take it before the source, so a source write that fails leaves the new credential in use
    await this.vault.replaceCredential(this.context.sessionId, providerName, credential, config.scope, this.userId, {
      type,
      caller: this.caller,
      storedTtl: config.storedTtl,
    });
    this.cache.set(
      providerName,
      {
        credential,
        providerId: providerName,
        acquiredAt: Date.now(),
        expiresAt: extractCredentialExpiry(credential),
        isValid: true,
        scope: config.scope,
      },
      config.cacheTtl,
    );
    await this.writeToSource(providerName, config.scope, credential);
  }

  /** Give the credential source a credential the vault now keeps; its failure is thrown, saying the vault keeps it. */
  private async writeToSource(providerName: string, scope: CredentialScope, credential: Credential): Promise<void> {
    if (!this.source?.set) return;
    try {
      await this.source.set(this.sourceRequest(providerName, scope), credential);
    } catch (error) {
      throw new CredentialStorageError(
        `The credential of "${providerName}" is kept and in use, but authProvidersVault.source could not store it ` +
          `(${error instanceof Error ? error.name : typeof error}); set it again to store it there too`,
      );
    }
  }

  /**
   * Run a change once the caller's earlier changes on this instance are done, so the source and the vault never end up
   * with the credentials of two different changes.
   */
  private oneChangeAtATime<T>(change: () => Promise<T>): Promise<T> {
    let queues = changeQueuesOfVaults.get(this.vault);
    if (!queues) {
      queues = new Map();
      changeQueuesOfVaults.set(this.vault, queues);
    }
    const callerKey =
      this.userId !== undefined ? `user:${JSON.stringify(this.userId)}` : `session:${this.context.sessionId}`;
    const earlier = queues.get(callerKey) ?? Promise.resolve();
    const run = earlier.then(change, change);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    queues.set(callerKey, settled);
    void settled.then(() => {
      if (queues.get(callerKey) === settled) queues.delete(callerKey);
    });
    return run;
  }

  /** After the source deleted some of the caller's credentials and not others: revoke the deleted ones here too. */
  private async revokeDeletedFromSource(
    requests: CredentialSourceRequest[],
    failures: SourceDeleteFailure[],
  ): Promise<SourceDeleteFailure[]> {
    const failed = new Set(failures.map(({ provider }) => provider));
    const vaultFailures: SourceDeleteFailure[] = [];
    for (const { provider, scope } of requests) {
      if (failed.has(provider)) continue;
      this.cache.invalidate(provider);
      await this.vault
        .revokeCredential(this.context.sessionId, provider, scope, this.userId, this.caller)
        .catch((error: unknown) => vaultFailures.push({ provider, error }));
    }
    return vaultFailures;
  }

  /** The provider, when the caller's credential for it can be changed: one kept for this user or session. */
  private changeableProvider(providerName: string, operation: string): NormalizedProviderConfig {
    const config = this.registry.get(providerName);
    if (!config) {
      throw new CredentialChangeRefusedError(providerName, operation, 'no provider has that name');
    }
    if (config.scope === 'global') {
      throw new CredentialChangeRefusedError(
        providerName,
        operation,
        'its scope is global, so it belongs to the server, not the caller',
      );
    }
    if (config.scope === 'user' && !this.userId) {
      throw new CredentialChangeRefusedError(
        providerName,
        operation,
        'its scope is user, and the caller is not signed in',
      );
    }
    if (config.scope === 'session' && this.context.sessionId.startsWith(UNIDENTIFIED_SESSION_PREFIX)) {
      throw new CredentialChangeRefusedError(
        providerName,
        operation,
        'its scope is session, and the caller has no verified session',
      );
    }
    return config;
  }

  /**
   * Keep a credential a load returned, unless the caller's credentials changed while it loaded (`set()`, `rotate()`,
   * `revoke()`, here or on another instance): then what the vault keeps now is answered, and the load is dropped.
   */
  private async keepLoaded<T extends Credential>(
    providerName: string,
    config: NormalizedProviderConfig<T>,
    loaded: ResolvedCredential<T>,
    mark: string | null | symbol,
  ): Promise<ResolvedCredential<T> | null> {
    if ((await this.changeMarkOf(config)) !== mark) {
      const current = await this.loadFromVault<T>(providerName, config);
      if (!current || !this.isValid(current)) return null;
      this.cache.set(providerName, current, config.cacheTtl);
      return current;
    }
    await this.storeInVault(providerName, loaded, config);
    this.cache.set(providerName, loaded, config.cacheTtl);
    return loaded;
  }

  /** The change mark, or a value no other read equals when it cannot be read: the load is then taken as overtaken. */
  private changeMarkOf(config: { scope: CredentialScope }): Promise<string | null | symbol> {
    return this.vault
      .changeMark(this.context.sessionId, config.scope, this.userId)
      .catch(() => Symbol('unreadable change mark'));
  }

  /**
   * Delete the caller's credentials from the credential source, and answer the ones it could not delete. A source that
   * cannot delete refuses the revocation, before anything changes, when it keeps a live one of them: the next `get()`
   * would read it from the source again.
   */
  private async deleteFromSource(
    requests: CredentialSourceRequest[],
    operation: string,
  ): Promise<SourceDeleteFailure[]> {
    const source = this.source;
    if (!source) return [];
    if (source.delete) {
      if (requests.length === 1) {
        await source.delete(requests[0]);
        return [];
      }
      const failures: SourceDeleteFailure[] = [];
      for (const request of requests) {
        await source.delete(request).catch((error: unknown) => failures.push({ provider: request.provider, error }));
      }
      return failures;
    }
    for (const request of requests) {
      if (isLive(await source.get(request))) {
        throw new CredentialChangeRefusedError(
          request.provider,
          operation,
          'authProvidersVault.source keeps it and has no delete(), so it would be read again',
        );
      }
    }
    return [];
  }

  /** The caller's credential from the credential source, or null when there is no source or it has none. */
  private async loadFromSource<T extends Credential>(
    providerName: string,
    config: NormalizedProviderConfig<T>,
  ): Promise<ResolvedCredential<T> | null> {
    if (!this.source) return null;
    const credential = (await this.source.get(this.sourceRequest(providerName, config.scope))) as T | null;
    if (!credential) return null;
    if (!isLive(credential)) {
      this.logger?.debug(`The credential source answered an expired credential for "${providerName}"`);
      return null;
    }
    const expiresAt = extractCredentialExpiry(credential);
    return {
      credential,
      providerId: providerName,
      acquiredAt: Date.now(),
      expiresAt,
      isValid: true,
      scope: config.scope,
    };
  }

  private sourceRequest(provider: string, scope: CredentialScope): CredentialSourceRequest {
    return { provider, scope, ...(this.caller.user && { user: this.caller.user }), sessionId: this.context.sessionId };
  }

  /**
   * Who the caller's `user` credentials belong to: the user qualified by its issuer or tenant, else the bare subject;
   * undefined for a caller who isn't signed in.
   */
  private get userId(): UserStoreOwner | undefined {
    const { userSub, userKey } = this.context;
    return userSub !== undefined && userKey !== undefined ? qualifiedUser(userSub, userKey) : userSub;
  }

  /**
   * Load credential from vault storage
   */
  private async loadFromVault<T extends Credential>(
    providerName: string,
    config: NormalizedProviderConfig<T>,
  ): Promise<ResolvedCredential<T> | null> {
    try {
      const credential = await this.vault.getCredential<T>(
        this.context.sessionId,
        providerName,
        config.scope,
        this.userId,
      );

      if (!credential) {
        return null;
      }

      return {
        credential,
        providerId: providerName,
        acquiredAt: Date.now(), // We don't store acquiredAt in vault
        expiresAt: extractCredentialExpiry(credential),
        isValid: true,
        scope: config.scope,
      };
    } catch (error) {
      this.logger?.warn(`Failed to load from vault "${providerName}":`, error);
      return null;
    }
  }

  /**
   * Store credential in vault storage
   */
  private async storeInVault<T extends Credential>(
    providerName: string,
    resolved: ResolvedCredential<T>,
    config: NormalizedProviderConfig<T>,
  ): Promise<void> {
    try {
      await this.vault.storeCredential(
        this.context.sessionId,
        providerName,
        resolved.credential,
        config.scope,
        this.userId,
        config.cacheTtl,
      );
    } catch (error) {
      this.logger?.warn(`Failed to store in vault "${providerName}":`, error);
    }
  }

  /**
   * Check if a resolved credential is still valid
   */
  private isValid(resolved: ResolvedCredential): boolean {
    if (!resolved.isValid) {
      return false;
    }

    if (resolved.expiresAt && Date.now() >= resolved.expiresAt) {
      return false;
    }

    return true;
  }

  /**
   * Generate default headers for a credential type
   */
  private defaultHeaders(credential: Credential): Record<string, string> {
    switch (credential.type) {
      case 'oauth':
      case 'oauth_pkce':
        return { Authorization: `${credential.tokenType} ${credential.accessToken}` };

      case 'bearer':
        return { Authorization: `Bearer ${credential.token}` };

      case 'api_key':
        if (credential.headerPrefix) {
          return { [credential.headerName]: `${credential.headerPrefix}${credential.key}` };
        }
        return { [credential.headerName]: credential.key };

      case 'basic': {
        const value = `${credential.username}:${credential.password}`;
        const encoded = credential.encodedValue ?? base64Encode(new TextEncoder().encode(value));
        return { Authorization: `Basic ${encoded}` };
      }

      case 'custom':
        return credential.headers ?? {};

      // SSH keys, mTLS, private keys, service accounts don't have standard HTTP headers
      case 'ssh_key':
      case 'mtls':
      case 'private_key':
      case 'service_account':
        return {};

      default:
        return {};
    }
  }
}
