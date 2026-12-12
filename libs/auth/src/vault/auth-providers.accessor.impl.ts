/**
 * AuthProvidersAccessorImpl - Implementation of AuthProvidersAccessor
 *
 * Provides runtime access to credential providers in tool contexts.
 * Handles caching, vault storage, lazy loading, and credential refresh.
 */

import { base64Encode } from '@frontmcp/utils';

import type { AuthLogger } from '../common/auth-logger.interface';
import {
  CredentialChangeRefusedError,
  CredentialProviderFailedError,
  CredentialStorageError,
  CredentialStoreUnavailableError,
} from '../errors/auth-internal.errors';
import { credentialSchema, type Credential } from '../session';
import { qualifiedUser, type UserStoreOwner } from '../utils/user-store-owner';
import type { AuthProvidersAccessor, CredentialOriginsSource } from './auth-providers.accessor';
import type { AuthProvidersRegistry, NormalizedProviderConfig } from './auth-providers.registry';
import type {
  CredentialChangeCaller,
  CredentialConnectionOptions,
  CredentialFactoryContext,
  CredentialScope,
  CredentialSource,
  CredentialSourceRequest,
  CredentialUseEvent,
  CredentialUseListener,
  GetCredentialOptions,
  ResolvedCredential,
} from './auth-providers.types';
import {
  UNIDENTIFIED_SESSION_PREFIX,
  type AuthProvidersVault,
  type CredentialOutsideVault,
  type CredentialVaultLock,
  type RevokedUpstream,
} from './auth-providers.vault';
import type { CredentialCache } from './credential-cache';
import {
  credentialNameOf,
  DEFAULT_CREDENTIAL_CONNECTION,
  isCredentialConnection,
  namedConnectionOf,
  parseCredentialName,
} from './credential-connection';
import { credentialFailureOf, logCredentialError } from './credential-failure';
import { extractCredentialExpiry, isLiveCredential as isLive, sameCredential } from './credential-helpers';
import type { LazyCredentialLoader } from './credential-loaders/lazy-loader';
import { withRedactedSerialization } from './credential-secrets';

/** A provider's credential for one of the caller's connections: `name` is where the cache and the vault keep it. */
interface CredentialTarget {
  provider: string;
  connection?: string;
  name: string;
}

function connectionField(connection: string | undefined): { connection?: string } {
  return connection === undefined ? {} : { connection };
}

/** A credential the source could not be read for during a revocation, so `onRevoke` was not given it. */
const UNREAD_IN_SOURCE = Symbol('unread in the credential source');

/** What the credential source gave a revocation's `onRevoke`, by credential name: what `deleteIf()` expects. */
type ReadFromSource = Map<string, Credential | null | typeof UNREAD_IN_SOURCE>;

/** A credential the source deleting failed for, with the error. */
interface SourceDeleteFailure {
  provider: string;
  error: unknown;
}

/** The changes running per caller, on each vault: a change waits for the caller's earlier ones. */
const changeQueuesOfVaults = new WeakMap<object, Map<string, Promise<void>>>();

/** A refresh running on this instance, and until when a refresh asked meanwhile takes its result. */
interface RunningRefresh {
  promise: Promise<ResolvedCredential | null>;
  joinableUntil: number;
}

const STALE_REFRESH = Symbol('stale refresh');

/** The refreshes running per caller and provider, on each vault. */
const refreshesOfVaults = new WeakMap<object, Map<string, RunningRefresh>>();

/** How long a wait for a lock lasts at most before it looks again, in ms. */
const MAX_LOCK_POLL_MS = 250;

let unappliedGetOptionsNoted = false;

/** Say once per process that `get()` was given `scopes` or `timeout`, which it accepts but does not apply yet. */
function noteUnappliedGetOptions(logger: AuthLogger | undefined): void {
  if (unappliedGetOptionsNoted || !logger) return;
  unappliedGetOptionsNoted = true;
  logger.warn(
    'this.authProviders.get() was given scopes or timeout, which are accepted but not applied yet: the ' +
      'credential is acquired as without them. Only forceRefresh changes what get() does.',
  );
}

/** A copy of what a source handed out, member by member; a member that can't be copied (a function, a Map holding one) is kept as is. */
function snapshotOf<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    if (Array.isArray(value)) return value.map((item: unknown) => snapshotOf(item)) as T;
    if (isPlainObject(value)) {
      return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, snapshotOf(member)])) as T;
    }
    return value;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** A copy the refresh function can't change, so the credential it was given is still known after it ran. */
function copyOf<T extends Credential | undefined>(credential: T): T {
  return credential === undefined ? credential : structuredClone(credential);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * AuthProvidersAccessorImpl - Runtime implementation
 */
export class AuthProvidersAccessorImpl implements AuthProvidersAccessor, CredentialOriginsSource {
  /** How many times this request revoked credentials no change mark records: those of a caller with no identity. */
  private revocations = 0;

  constructor(
    private readonly registry: AuthProvidersRegistry,
    private readonly vault: AuthProvidersVault,
    private readonly cache: CredentialCache,
    private readonly loader: LazyCredentialLoader,
    private readonly context: CredentialFactoryContext & { sessionId: string },
    private readonly logger?: AuthLogger,
    /** Whose credentials `set()`, `rotate()`, `revoke()` and `revokeAll()` report changing. */
    private readonly caller: CredentialChangeCaller = {},
    /** Where credentials live outside the vault, asked before the factory. */
    private readonly source?: CredentialSource,
    /** Told of each credential `get()` and `refresh()` hand out, so the server can keep it out of the tool's result. */
    private readonly onHandOut?: (providerName: string, credential: Credential) => void,
    /** Told of each credential a factory, the source or a refresh gives the caller, and of each that fails. */
    private readonly onUse?: CredentialUseListener,
  ) {}

  async get<T extends Credential = Credential>(
    providerName: string,
    options?: GetCredentialOptions,
  ): Promise<ResolvedCredential<T> | null> {
    const target = this.targetOf(providerName, options?.connection, 'get');
    try {
      return this.handOut(target, await this.resolve<T>(target, options));
    } catch (error) {
      this.noteFailure(error, target.connection);
      throw error;
    }
  }

  private async resolve<T extends Credential>(
    target: CredentialTarget,
    options?: GetCredentialOptions,
  ): Promise<ResolvedCredential<T> | null> {
    if (options?.scopes !== undefined || options?.timeout !== undefined) noteUnappliedGetOptions(this.logger);

    // 1. Check if provider is registered
    const config = this.registry.get<T>(target.provider);
    if (!config) {
      this.logger?.debug(`Provider "${target.provider}" is not registered`);
      return null;
    }
    if (options?.forceRefresh) this.assertRefreshableByCaller(target.provider, config);

    // 2. Check cache (unless force refresh)
    if (!options?.forceRefresh) {
      const cached = this.cache.get<T>(target.name);
      if (cached && this.isValid(cached)) {
        this.logger?.debug(`Cache hit for "${target.name}"`);
        return cached;
      }
    }

    // 3. Try vault storage
    if (!options?.forceRefresh) {
      const fromVault = await this.loadFromVault<T>(target, config);
      if (fromVault && this.isValid(fromVault)) {
        this.cache.set(target.name, fromVault, config.cacheTtl);
        this.logger?.debug(`Vault hit for "${target.name}"`);
        return fromVault;
      }
    }

    // 4. Ask the credential source, then load via factory
    const mark = await this.changeMarkOf(config);
    const fromSource = await this.loadFromSource<T>(target, config);
    const loaded = fromSource ?? (await this.loader.load(config, this.factoryContextOf(target)));
    if (!loaded) {
      return null;
    }
    this.noteUse({
      type: fromSource ? 'source-hit' : 'acquired',
      providers: [target.provider],
      ...connectionField(target.connection),
    });

    // 5. Store in vault and cache
    return this.keepLoaded(target, config, loaded as ResolvedCredential<T>, mark);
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

    settled.forEach((outcome, index) => {
      if (outcome.status === 'fulfilled') results.set(outcome.value.name, outcome.value.result);
      else this.logUnlessLogged(`Failed to load credential "${providerNames[index]}"`, outcome.reason);
    });

    return results;
  }

  async headers(providerName: string, options?: CredentialConnectionOptions): Promise<Record<string, string>> {
    const resolved = await this.get(providerName, options);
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

  async refresh(providerName: string, options?: CredentialConnectionOptions): Promise<ResolvedCredential | null> {
    const target = this.targetOf(providerName, options?.connection, 'refresh');
    return this.handOut(target, await this.refreshCredential(target));
  }

  /** The credential a caller gets: its serialization is redacted, and the server is told it was handed out. */
  private handOut<T extends Credential>(
    target: CredentialTarget,
    resolved: ResolvedCredential<T> | null,
  ): ResolvedCredential<T> | null {
    if (!resolved) return null;
    this.onHandOut?.(target.provider, resolved.credential);
    return { ...resolved, credential: withRedactedSerialization(resolved.credential) };
  }

  private async refreshCredential(target: CredentialTarget): Promise<ResolvedCredential | null> {
    const config = this.registry.get(target.provider);
    if (!config) {
      this.logger?.debug(`Cannot refresh: provider "${target.provider}" not registered`);
      return null;
    }
    this.assertRefreshableByCaller(target.provider, config);

    try {
      const mark = await this.changeMarkOf(config);
      const refreshed = await this.oneRefreshAtATime(target, config);
      // A change on this caller meanwhile (a revoke, here or elsewhere) wins over the refresh
      if ((await this.changeMarkOf(config)) !== mark) {
        this.cache.invalidate(target.name);
        const current = await this.liveFromVault(target, config);
        if (current) this.cache.set(target.name, current, config.cacheTtl);
        return current;
      }
      if (!refreshed) return null;
      // A refresh that outlived its lock may have been replaced by a newer one: the vault's is answered then
      const kept = await this.liveFromVault(target, config);
      const answer = kept && !sameCredential(kept.credential, refreshed.credential) ? kept : refreshed;
      this.cache.set(target.name, answer, config.cacheTtl);
      return answer;
    } catch (error) {
      this.noteFailure(error, target.connection);
      if (error instanceof CredentialStoreUnavailableError) throw error;
      this.logUnlessLogged(`Failed to refresh credential "${target.name}"`, error);
      return null;
    }
  }

  async has(providerName: string, options?: CredentialConnectionOptions): Promise<boolean> {
    const target = this.targetOf(providerName, options?.connection, 'check');
    // Check cache first, but validate the entry
    const cached = this.cache.get(target.name);
    if (cached) {
      if (this.isValid(cached)) {
        return true;
      }
      // Cached credential is invalid/expired, remove it
      this.cache.invalidate(target.name);
    }

    // Check vault
    const config = this.registry.get(target.provider);
    if (!config) {
      return false;
    }

    const fromVault = await this.loadFromVault(target, config);
    return fromVault !== null && this.isValid(fromVault);
  }

  isRegistered(providerName: string): boolean {
    return this.registry.has(providerName);
  }

  invalidate(providerName: string, options?: CredentialConnectionOptions): void {
    const { name } = this.targetOf(providerName, options?.connection, 'invalidate');
    this.cache.invalidate(name);
    this.logger?.debug(`Invalidated cache for "${name}"`);
  }

  invalidateAll(): void {
    this.cache.invalidateAll();
    this.logger?.debug('Invalidated all cached credentials');
  }

  async set(providerName: string, credential: Credential, options?: CredentialConnectionOptions): Promise<void> {
    const target = this.targetOf(providerName, options?.connection, 'set');
    await this.oneChangeAtATime(() => this.replace(target, credential, 'set'));
  }

  async rotate(providerName: string, credential: Credential, options?: CredentialConnectionOptions): Promise<void> {
    const target = this.targetOf(providerName, options?.connection, 'rotate');
    await this.oneChangeAtATime(() => this.replace(target, credential, 'rotated'));
  }

  async revoke(providerName: string, options?: CredentialConnectionOptions): Promise<void> {
    const target = this.targetOf(providerName, options?.connection, 'revoke');
    const config = this.changeableProvider(providerName, 'revoke');
    await this.oneChangeAtATime(async () => {
      const sourceRequest = this.sourceRequest(target, config.scope);
      await this.refuseWhereSourceKeeps([sourceRequest], 'revoke');
      const readFromSource: ReadFromSource = new Map();
      const revokedUpstream = await this.vault.revokeUpstream(
        this.context.sessionId,
        target.name,
        config.scope,
        this.userId,
        this.caller,
        this.outsideVault(readFromSource),
      );
      await this.deleteFromSource([sourceRequest], readFromSource);
      this.cache.invalidate(target.name);
      await this.vault.revokeCredential(
        this.context.sessionId,
        target.name,
        config.scope,
        this.userId,
        this.caller,
        revokedUpstream,
      );
    });
  }

  async revokeAll(): Promise<string[]> {
    const requests = this.registry.getNames().flatMap((name) => {
      const config = this.registry.get(name);
      const scope = config?.scope;
      return scope === 'session' || (scope === 'user' && this.userId)
        ? [this.sourceRequest({ provider: name }, scope, config?.connections === true)]
        : [];
    });
    // A caller with neither a user nor a verified session keeps nothing in the vault: only the credential source is asked
    const inVault = this.userId !== undefined || !this.context.sessionId.startsWith(UNIDENTIFIED_SESSION_PREFIX);
    return this.oneChangeAtATime(async () => {
      await this.refuseWhereSourceKeeps(requests, 'revoke');
      this.refuseUnlistedConnections(requests);
      const readFromSource: ReadFromSource = new Map();
      const revokedUpstream = inVault
        ? await this.vault.revokeAllUpstream(
            this.context.sessionId,
            this.userId,
            this.caller,
            this.outsideVault(readFromSource),
          )
        : undefined;
      const failures = await this.deleteFromSource(requests, inVault ? readFromSource : undefined);
      // No change mark is written for such a caller, so this request's own loads still running are dropped here
      if (!inVault) this.revocations++;
      if (failures.length > 0) {
        const vaultFailures = await this.revokeDeletedFromSource(requests, failures, inVault, revokedUpstream);
        const all = [...failures, ...vaultFailures];
        throw all.length === 1
          ? all[0].error
          : new AggregateError(
              all.map(({ error }) => error),
              `revokeAll() could not revoke the credentials of ${all.map(({ provider }) => `"${provider}"`).join(', ')}`,
            );
      }
      this.cache.invalidateAll();
      return inVault
        ? this.vault.revokeAllCredentials(this.context.sessionId, this.userId, this.caller, revokedUpstream)
        : [];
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

  private async replace(target: CredentialTarget, given: Credential, type: 'set' | 'rotated'): Promise<void> {
    // A plain copy: a credential from get() would otherwise be kept as its redacted serialization
    const credential = { ...given };
    const config = this.changeableProvider(target.provider, type === 'set' ? 'set' : 'rotate');
    if (!credentialSchema.safeParse(credential).success) {
      throw new CredentialChangeRefusedError(
        target.provider,
        type === 'set' ? 'set' : 'rotate',
        'it is not a credential of a known type',
      );
    }
    // The vault first: reads take it before the source, so a source write that fails leaves the new credential in use
    await this.vault.replaceCredential(this.context.sessionId, target.name, credential, config.scope, this.userId, {
      type,
      caller: this.caller,
      storedTtl: config.storedTtl,
    });
    this.cache.set(
      target.name,
      {
        credential,
        providerId: target.provider,
        ...connectionField(target.connection),
        acquiredAt: Date.now(),
        expiresAt: extractCredentialExpiry(credential),
        isValid: true,
        scope: config.scope,
      },
      config.cacheTtl,
    );
    await this.writeToSource(target, config.scope, credential);
  }

  /** Give the credential source a credential the vault now keeps; its failure is thrown, saying the vault keeps it. */
  private async writeToSource(target: CredentialTarget, scope: CredentialScope, credential: Credential): Promise<void> {
    if (!this.source?.set) return;
    try {
      await this.source.set(this.sourceRequest(target, scope), credential);
    } catch (error) {
      throw new CredentialStorageError(
        `The credential of "${target.name}" is kept and in use, but authProvidersVault.source could not store it ` +
          `(${error instanceof Error ? error.name : typeof error}); set it again to store it there too`,
      );
    }
  }

  /**
   * Run a change once the caller's earlier changes on this instance are done, so the source and the vault never end up
   * with the credentials of two different changes. With a credential source, a change also holds the caller's change
   * lock in the store, which makes that unlikely across instances but not certain: a change that outlives `lockTtl`
   * keeps writing after another took the lock, and a change runs without it after waiting twice `lockTtl`, or when the
   * store can't take it atomically or fails to.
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
    const locked = this.source
      ? () => this.withStoreLock(() => this.vault.lockChanges(this.context.sessionId, this.userId), change)
      : change;
    const run = earlier.then(locked, locked);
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

  /** Join the caller's refresh of the provider already running on this instance, else run one. */
  private oneRefreshAtATime(
    target: CredentialTarget,
    config: NormalizedProviderConfig,
  ): Promise<ResolvedCredential | null> {
    let refreshes = refreshesOfVaults.get(this.vault);
    if (!refreshes) {
      refreshes = new Map();
      refreshesOfVaults.set(this.vault, refreshes);
    }
    const owner =
      config.scope === 'global'
        ? 'global'
        : config.scope === 'user' && this.userId !== undefined
          ? `user:${JSON.stringify(this.userId)}`
          : `session:${this.context.sessionId}`;
    const key = JSON.stringify([target.name, owner]);
    const running = refreshes.get(key);
    if (running && Date.now() < running.joinableUntil) return this.joinUntilStale(running, target, config);
    // Joined only while its store lock lasts, so a refresh that never ends is replaced as on another instance
    const entry: RunningRefresh = {
      promise: this.refreshUnderLock(target, config).finally(() => {
        if (refreshes.get(key) === entry) refreshes.delete(key);
      }),
      joinableUntil: Date.now() + this.vault.lockTtl,
    };
    refreshes.set(key, entry);
    return entry.promise;
  }

  /** The running refresh's result, or once it is joinable no longer, a refresh of this request's own. */
  private async joinUntilStale(
    running: RunningRefresh,
    target: CredentialTarget,
    config: NormalizedProviderConfig,
  ): Promise<ResolvedCredential | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stale = new Promise<typeof STALE_REFRESH>((resolve) => {
      timer = setTimeout(() => resolve(STALE_REFRESH), running.joinableUntil - Date.now());
    });
    try {
      const result = await Promise.race([running.promise, stale]);
      return result === STALE_REFRESH ? this.oneRefreshAtATime(target, config) : result;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Refresh the credential the vault keeps, while holding its refresh lock on every instance that shares the store; a
   * refresh that finds the lock held waits until another credential is kept, and answers it. A lifecycle change
   * (`set()`, `rotate()`, `revoke()`) since the credential was read stops the refresh: what the vault keeps then is
   * answered.
   */
  private async refreshUnderLock(
    target: CredentialTarget,
    config: NormalizedProviderConfig,
  ): Promise<ResolvedCredential | null> {
    const mark = await this.changeMarkOf(config);
    const refreshing = copyOf(
      (await this.loadFromVault(target, config))?.credential ?? this.cache.get(target.name)?.credential,
    );
    return this.withStoreLock(
      () => this.vault.lockRefresh(this.context.sessionId, target.name, config.scope, this.userId),
      async () => {
        if ((await this.changeMarkOf(config)) !== mark) return this.liveFromVault(target, config);
        return (
          (await this.keptInstead(target, config, refreshing)) ??
          (await this.refreshFrom(target, config, refreshing, mark))
        );
      },
      () => this.keptInstead(target, config, refreshing),
    );
  }

  /**
   * Run `work` holding the lock `take` takes, waiting while another holder has it; `meanwhile` may answer instead after
   * each wait. The lock lapses after `lockTtl`, so a holder that stopped blocks no longer; after twice that, `work` runs
   * without it.
   */
  private async withStoreLock<R>(
    take: () => Promise<CredentialVaultLock | null | undefined>,
    work: () => Promise<R>,
    meanwhile?: () => Promise<R | null>,
  ): Promise<R> {
    const giveUpAt = Date.now() + 2 * this.vault.lockTtl;
    for (let attempt = 0; ; attempt++) {
      const lock = await take();
      if (lock !== null || Date.now() >= giveUpAt) {
        try {
          return await work();
        } finally {
          await lock?.release();
        }
      }
      await delay(Math.min(25 * 2 ** attempt, MAX_LOCK_POLL_MS));
      const answer = await meanwhile?.();
      if (answer) return answer;
    }
  }

  private async refreshFrom(
    target: CredentialTarget,
    config: NormalizedProviderConfig,
    existingCredential: Credential | undefined,
    mark: string | null | symbol,
  ): Promise<ResolvedCredential | null> {
    const refreshed = await this.loader.refresh(config, {
      ...this.factoryContextOf(target),
      existingCredential: copyOf(existingCredential) as Credential,
    });
    if (!refreshed) return null;
    this.noteUse({ type: 'refreshed', providers: [target.provider], ...connectionField(target.connection) });
    return this.keepLoaded(target, config, refreshed, mark, { refreshed: existingCredential });
  }

  /** A live credential the vault keeps in place of the one being refreshed, kept by another refresh or change. */
  private async keptInstead<T extends Credential>(
    target: CredentialTarget,
    config: NormalizedProviderConfig<T>,
    refreshing: Credential | undefined,
  ): Promise<ResolvedCredential<T> | null> {
    const current = await this.loadFromVault<T>(target, config);
    return current && this.isValid(current) && !sameCredential(current.credential, refreshing) ? current : null;
  }

  /**
   * After the source deleted some of the caller's credentials and not others: revoke the deleted ones here too, every
   * connection of a provider whose connections the source deleted.
   */
  private async revokeDeletedFromSource(
    requests: CredentialSourceRequest[],
    failures: SourceDeleteFailure[],
    inVault: boolean,
    revokedUpstream: RevokedUpstream | undefined,
  ): Promise<SourceDeleteFailure[]> {
    const failed = new Set(failures.map(({ provider }) => provider));
    const vaultFailures: SourceDeleteFailure[] = [];
    for (const { provider, scope, allConnections } of requests) {
      if (failed.has(provider)) continue;
      for (const name of this.cache.keys()) {
        if (parseCredentialName(name).provider === provider) this.cache.invalidate(name);
      }
      if (!inVault) continue;
      const { sessionId } = this.context;
      const revoking = allConnections
        ? this.vault.revokeConnections(sessionId, provider, scope, this.userId, this.caller, revokedUpstream)
        : this.vault.revokeCredential(sessionId, provider, scope, this.userId, this.caller, revokedUpstream);
      await revoking.catch((error: unknown) => vaultFailures.push({ provider, error }));
    }
    return vaultFailures;
  }

  /**
   * The credential source as the vault asks it for a credential to revoke upstream, expired or not, by the provider's
   * own scope, and for the named connections it keeps (`listConnections()`). A source without `delete()` gives none:
   * it would keep a credential revoked upstream. What it gives is noted in `readFromSource`, by credential name.
   */
  private outsideVault(readFromSource: ReadFromSource): CredentialOutsideVault | undefined {
    const source = this.source;
    if (!source?.delete) return undefined;
    return {
      get: async ({ provider, connection, scope }) => {
        if (this.registry.get(provider)?.scope !== scope) return null;
        const name = credentialNameOf(provider, connection);
        try {
          const credential = await this.askSource(this.sourceRequest({ provider, connection }, scope), (request) =>
            source.get(request),
          );
          if (!source.deleteIf) {
            readFromSource.set(name, credential);
            return credential;
          }
          // Copies: a source that changes the object it returned in place never changes what onRevoke and deleteIf() see
          const seen = credential && snapshotOf(credential);
          readFromSource.set(name, seen);
          return seen && snapshotOf(seen);
        } catch (error) {
          readFromSource.set(name, UNREAD_IN_SOURCE);
          throw error;
        }
      },
      ...(source.deleteIf && { rotates: true }),
      ...(source.listConnections && {
        connections: (provider: string, scope: CredentialScope) => this.connectionsInSource(provider, scope),
      }),
    };
  }

  /** The named connections the source lists for the caller with a provider; none without `listConnections()`. */
  private async connectionsInSource(provider: string, scope: CredentialScope): Promise<string[]> {
    const source = this.source;
    if (!source?.listConnections || this.registry.get(provider)?.scope !== scope) return [];
    const { connection: _none, ...request } = this.sourceRequest({ provider }, scope);
    const listed = await this.askSource(request, (asked) => source.listConnections?.(asked) ?? Promise.resolve([]));
    return listed.filter(
      (connection) => connection !== DEFAULT_CREDENTIAL_CONNECTION && isCredentialConnection(connection),
    );
  }

  /** Refuse a request's refresh of a `global` provider's shared credential, unless the provider opts in. */
  private assertRefreshableByCaller(
    providerName: string,
    config: Pick<NormalizedProviderConfig, 'scope' | 'refreshableByCaller'>,
  ): void {
    if (config.scope === 'global' && config.refreshableByCaller !== true) {
      throw new CredentialChangeRefusedError(
        providerName,
        'refresh',
        'its scope is global, so it belongs to the server, not the caller; set refreshableByCaller: true on the provider to let a request refresh it',
      );
    }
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
   * `revoke()`, here or on another instance): then what the vault keeps now is answered, and the load is dropped. A
   * refresh is kept only while the vault still keeps the credential it refreshed; else the newer one is answered.
   */
  private async keepLoaded<T extends Credential>(
    target: CredentialTarget,
    config: NormalizedProviderConfig<T>,
    loaded: ResolvedCredential<T>,
    mark: string | null | symbol,
    refresh?: { refreshed: Credential | undefined },
  ): Promise<ResolvedCredential<T> | null> {
    if ((await this.changeMarkOf(config)) !== mark) {
      const current = await this.loadFromVault<T>(target, config);
      if (!current || !this.isValid(current)) return null;
      this.cache.set(target.name, current, config.cacheTtl);
      return current;
    }
    if (refresh) return this.keepRefreshed(target, config, loaded, refresh.refreshed, mark);
    await this.storeInVault(target, loaded, config);
    this.cache.set(target.name, loaded, config.cacheTtl);
    return loaded;
  }

  /**
   * Store a refreshed credential unless the vault keeps a live one other than the credential it was refreshed from; then
   * that newer one is answered, and the refresh is dropped.
   */
  private async keepRefreshed<T extends Credential>(
    target: CredentialTarget,
    config: NormalizedProviderConfig<T>,
    loaded: ResolvedCredential<T>,
    refreshedFrom: Credential | undefined,
    mark: string | null | symbol,
  ): Promise<ResolvedCredential<T> | null> {
    let newer: Credential | null | undefined;
    try {
      newer = await this.vault.storeRefreshedCredential(
        this.context.sessionId,
        target.name,
        loaded.credential,
        config.scope,
        this.userId,
        config.cacheTtl,
        (kept) => kept === null || sameCredential(kept, refreshedFrom),
        async () => (await this.changeMarkOf(config)) === mark,
      );
    } catch (error) {
      if (this.vault.failsOnStoreError) throw this.vault.storeFailure(error, target.provider, 'write');
      logCredentialError(this.logger, `Failed to store in vault "${target.name}"`, error);
    }
    if (newer === undefined) {
      this.cache.set(target.name, loaded, config.cacheTtl);
      return loaded;
    }
    this.logger?.debug(`Another refresh of "${target.name}" kept a newer credential; this one is dropped`);
    const current = await this.liveFromVault<T>(target, config);
    if (current) this.cache.set(target.name, current, config.cacheTtl);
    return current;
  }

  /** The live credential the vault keeps for the caller, or null. */
  private async liveFromVault<T extends Credential>(
    target: CredentialTarget,
    config: NormalizedProviderConfig<T>,
  ): Promise<ResolvedCredential<T> | null> {
    const current = await this.loadFromVault<T>(target, config);
    return current && this.isValid(current) ? current : null;
  }

  /**
   * The change mark, or a value no other read equals when it cannot be read: the load is then taken as overtaken. With
   * `onStoreError: 'fail'`, a mark that cannot be read throws `CredentialStoreUnavailableError` instead.
   */
  private changeMarkOf(config: Pick<NormalizedProviderConfig, 'name' | 'scope'>): Promise<string | null | symbol> {
    const revocations = this.revocations;
    return this.vault.changeMark(this.context.sessionId, config.scope, this.userId).then(
      (mark) => (revocations === 0 ? mark : JSON.stringify([revocations, mark])),
      (error: unknown) => {
        if (this.vault.failsOnStoreError) throw this.vault.storeFailure(error, config.name, 'read');
        return Symbol('unreadable change mark');
      },
    );
  }

  /**
   * Refuse a revocation a source without `delete()` can't follow, before anything changes (no upstream revocation
   * either): it keeps a live credential of a request, which the next `get()` would read from it again, or any credential
   * of a provider whose `onRevoke` would revoke it upstream (an expired one may still hold a refresh token), which
   * `onRevoke` is not handed, as the source would keep it.
   */
  private async refuseWhereSourceKeeps(requests: CredentialSourceRequest[], operation: string): Promise<void> {
    const source = this.source;
    if (!source || source.delete) return;
    for (const request of requests) {
      const revokesUpstream = this.vault.revokesUpstream(request.provider);
      for (const asked of await this.eachConnectionOf(request)) {
        const kept = await this.askSource(asked, (each) => source.get(each));
        if (isLive(kept) || (kept && revokesUpstream)) {
          throw new CredentialChangeRefusedError(
            request.provider,
            operation,
            isLive(kept)
              ? 'authProvidersVault.source keeps it and has no delete(), so it would be read again'
              : 'authProvidersVault.source keeps it and has no delete(), so onRevoke could not revoke it upstream',
          );
        }
      }
    }
  }

  /**
   * Refuse, before anything changes, a `revokeAll()` a source with `deleteIf()` and no `listConnections()` can't follow
   * for a provider with `connections: true` and `onRevoke`: `onRevoke` would never see the named connections only the
   * source keeps, and `delete()` of them all would also take one rotated after its conditional delete.
   */
  private refuseUnlistedConnections(requests: CredentialSourceRequest[]): void {
    if (!this.source?.deleteIf || this.source.listConnections) return;
    const refused = requests.find(
      ({ provider, allConnections }) => allConnections && this.vault.revokesUpstream(provider),
    );
    if (refused) {
      throw new CredentialChangeRefusedError(
        refused.provider,
        'revoke',
        'authProvidersVault.source has deleteIf() but no listConnections(), so its named connections could not be revoked upstream',
      );
    }
  }

  /**
   * Delete the caller's credentials from a credential source that can, and answer the ones it could not delete.
   * `readFromSource` is undefined when no upstream revocation ran.
   */
  private async deleteFromSource(
    requests: CredentialSourceRequest[],
    readFromSource: ReadFromSource | undefined,
  ): Promise<SourceDeleteFailure[]> {
    const sourceDelete = this.source?.delete?.bind(this.source);
    if (!sourceDelete) return [];
    const deleteOne = (request: CredentialSourceRequest) =>
      this.deleteAsRevoked(request, readFromSource, (asked) => this.askSource(asked, sourceDelete));
    if (requests.length === 1) {
      await deleteOne(requests[0]);
      return [];
    }
    const failures: SourceDeleteFailure[] = [];
    for (const request of requests) {
      await deleteOne(request).catch((error: unknown) => failures.push({ provider: request.provider, error }));
    }
    return failures;
  }

  /**
   * Delete a request's credentials from the source. With `deleteIf()`, a provider with `onRevoke` is deleted only as
   * `onRevoke` saw it: each credential it was given while the source still keeps it. One the source rotated in since,
   * or could not be read, is kept, and the call throws once every other one was tried, so calling again revokes it.
   */
  private async deleteAsRevoked(
    request: CredentialSourceRequest,
    readFromSource: ReadFromSource | undefined,
    sourceDelete: (request: CredentialSourceRequest) => Promise<void>,
  ): Promise<void> {
    const deleteIf = this.source?.deleteIf?.bind(this.source);
    if (!deleteIf || !readFromSource || !this.vault.revokesUpstream(request.provider)) return sourceDelete(request);
    const ownName = credentialNameOf(request.provider, request.connection);
    const revoked = [...readFromSource].filter(([name]) => {
      const { provider, connection } = parseCredentialName(name);
      return provider === request.provider && (request.allConnections || connection === request.connection);
    });
    if (!readFromSource.has(ownName)) revoked.push([ownName, UNREAD_IN_SOURCE]);
    const kept: string[] = [];
    for (const [name, expected] of revoked) {
      const asked = this.sourceRequest(parseCredentialName(name), request.scope);
      if (expected === UNREAD_IN_SOURCE || !(await this.askSource(asked, (each) => deleteIf(each, expected)))) {
        kept.push(name);
      }
    }
    if (kept.length > 0) {
      throw new CredentialStorageError(
        `authProvidersVault.source keeps the credentials of ${kept.map((name) => `"${name}"`).join(', ')}: they could ` +
          'not be read, or changed while they were revoked upstream; calling again revokes them',
      );
    }
  }

  /**
   * A request for each connection it stands for: one `allConnections` request is one for the default connection and
   * one for each named connection the vault or the source (`listConnections()`) lists, since `get()` takes one.
   */
  private async eachConnectionOf(request: CredentialSourceRequest): Promise<CredentialSourceRequest[]> {
    if (!request.allConnections) return [request];
    const { allConnections: _all, ...defaultConnection } = request;
    const named = new Set([
      ...(await this.vault.connectionsOf(this.context.sessionId, request.provider, request.scope, this.userId)),
      ...(await this.connectionsInSource(request.provider, request.scope)),
    ]);
    return [defaultConnection, ...[...named].map((connection) => ({ ...defaultConnection, connection }))];
  }

  /** The caller's credential from the credential source, or null when there is no source or it has none. */
  private async loadFromSource<T extends Credential>(
    target: CredentialTarget,
    config: NormalizedProviderConfig<T>,
  ): Promise<ResolvedCredential<T> | null> {
    const source = this.source;
    if (!source) return null;
    const credential = (await this.askSource(this.sourceRequest(target, config.scope), (request) =>
      source.get(request),
    )) as T | null;
    if (!credential) return null;
    if (!isLive(credential)) {
      this.logger?.debug(`The credential source answered an expired credential for "${target.name}"`);
      return null;
    }
    const expiresAt = extractCredentialExpiry(credential);
    return {
      credential,
      providerId: target.provider,
      ...connectionField(target.connection),
      acquiredAt: Date.now(),
      expiresAt,
      isValid: true,
      scope: config.scope,
    };
  }

  /** Ask the credential source; an error it throws is replaced with `CredentialProviderFailedError` and logged. */
  private async askSource<T>(
    request: CredentialSourceRequest,
    ask: (request: CredentialSourceRequest) => Promise<T>,
  ): Promise<T> {
    try {
      return await ask(request);
    } catch (error) {
      throw credentialFailureOf(error, request.provider, 'source', this.logger);
    }
  }

  private noteUse(use: Pick<CredentialUseEvent, 'type' | 'providers' | 'connection' | 'reason' | 'errorId'>): void {
    this.onUse?.({ ...use, caller: this.caller, at: Date.now() });
  }

  /** Report a credential factory, refresh or source that threw, or a store that failed, with its error ID. */
  private noteFailure(error: unknown, connection: string | undefined): void {
    if (error instanceof CredentialStoreUnavailableError) {
      this.noteUse({
        type: 'store-error',
        providers: [error.provider],
        ...connectionField(connection),
        reason: error.operation,
        errorId: error.errorId,
      });
    }
    if (!(error instanceof CredentialProviderFailedError)) return;
    this.noteUse({
      type: 'factory-error',
      providers: [error.provider],
      ...connectionField(connection),
      reason: error.stage,
      errorId: error.errorId,
    });
  }

  /** Log an error with no message above debug level, unless it is a credential or store failure, logged where raised. */
  private logUnlessLogged(what: string, error: unknown): void {
    if (error instanceof CredentialProviderFailedError || error instanceof CredentialStoreUnavailableError) return;
    logCredentialError(this.logger, what, error);
  }

  private sourceRequest(
    { provider, connection }: Pick<CredentialTarget, 'provider' | 'connection'>,
    scope: CredentialScope,
    allConnections = false,
  ): CredentialSourceRequest {
    return {
      provider,
      ...connectionField(connection),
      ...(allConnections && { allConnections: true as const }),
      scope,
      ...(this.caller.user && { user: this.caller.user }),
      sessionId: this.context.sessionId,
    };
  }

  /**
   * The provider's credential for a connection: the default one when `connection` is unset or `'default'`.
   *
   * @throws AuthInvalidInputError for a connection that is not a connection id
   * @throws CredentialChangeRefusedError for a named connection of a registered provider without `connections: true`
   */
  private targetOf(provider: string, connection: string | undefined, operation: string): CredentialTarget {
    const named = namedConnectionOf(connection);
    if (named === undefined) return { provider, name: provider };
    const config = this.registry.get(provider);
    if (config && config.connections !== true) {
      throw new CredentialChangeRefusedError(
        provider,
        operation,
        'it keeps one credential per caller; set connections: true on the provider to name connections',
      );
    }
    return { provider, connection: named, name: credentialNameOf(provider, named) };
  }

  /** What the provider's factory and refresh are given: the request's context, and the named connection. */
  private factoryContextOf(target: CredentialTarget): CredentialFactoryContext {
    return target.connection === undefined ? this.context : { ...this.context, connection: target.connection };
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
    target: CredentialTarget,
    config: NormalizedProviderConfig<T>,
  ): Promise<ResolvedCredential<T> | null> {
    try {
      const credential = await this.vault.getCredential<T>(
        this.context.sessionId,
        target.name,
        config.scope,
        this.userId,
      );

      if (!credential) {
        return null;
      }

      return {
        credential,
        providerId: target.provider,
        ...connectionField(target.connection),
        acquiredAt: Date.now(), // We don't store acquiredAt in vault
        expiresAt: extractCredentialExpiry(credential),
        isValid: true,
        scope: config.scope,
      };
    } catch (error) {
      if (error instanceof CredentialStoreUnavailableError) throw error;
      logCredentialError(this.logger, `Failed to load from vault "${target.name}"`, error);
      return null;
    }
  }

  /**
   * Store credential in vault storage
   */
  private async storeInVault<T extends Credential>(
    target: CredentialTarget,
    resolved: ResolvedCredential<T>,
    config: NormalizedProviderConfig<T>,
  ): Promise<void> {
    try {
      await this.vault.storeCredential(
        this.context.sessionId,
        target.name,
        resolved.credential,
        config.scope,
        this.userId,
        config.cacheTtl,
      );
    } catch (error) {
      if (error instanceof CredentialStoreUnavailableError) throw error;
      logCredentialError(this.logger, `Failed to store in vault "${target.name}"`, error);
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
