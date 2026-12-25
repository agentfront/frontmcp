/**
 * AuthProvidersVault - Keeps auth provider credentials between requests, each encrypted under its own key with a TTL
 */

import type { Token } from '@frontmcp/di';
import {
  MAX_TTL_SECONDS,
  randomUUID,
  sha256Hex,
  StorageNotSupportedError,
  type NamespacedStorage,
  type StorageAdapter,
} from '@frontmcp/utils';

import type { AuthLogger } from '../common/auth-logger.interface';
import {
  AuthInvalidInputError,
  CredentialChangeRefusedError,
  CredentialProviderFailedError,
  CredentialStorageError,
  type CredentialStoreOperation,
  type CredentialStoreUnavailableError,
} from '../errors/auth-internal.errors';
import { normalizeIssuer } from '../jwks/jwks.utils';
import type { AppCredential, Credential } from '../session';
import { credentialUserOwner } from '../utils/credential-user-owner';
import { userStoreKeyPart, type UserStoreOwner } from '../utils/user-store-owner';
import type {
  AuthProvidersVaultKey,
  CredentialChangeCaller,
  CredentialChangeListener,
  CredentialChangeType,
  CredentialPrincipal,
  CredentialRevokeReason,
  CredentialScope,
  CredentialSource,
  CredentialUpstreamRevoker,
} from './auth-providers.types';
import {
  credentialNameOf,
  DEFAULT_CREDENTIAL_CONNECTION,
  isCredentialConnection,
  parseCredentialName,
} from './credential-connection';
import { credentialFailureOf, credentialStoreFailureOf, logCredentialError } from './credential-failure';
import { extractCredentialExpiry, isLiveCredential, sameCredential } from './credential-helpers';
import { CredentialKeyRing } from './credential-key-ring';

/** Session id prefix of a caller without a verified session, whose session credentials are never stored. */
export const UNIDENTIFIED_SESSION_PREFIX = 'unidentified:';

const DEFAULT_CREDENTIAL_TTL_MS = 3_600_000;
/** How long the mark of a lifecycle change is kept: longer than any credential load runs. */
const CHANGE_MARK_TTL_SECONDS = 3_600;
const DEFAULT_LOCK_TTL_MS = 15_000;
const UNDECRYPTABLE_WARNING =
  'authProvidersVault found a stored credential none of its keys decrypts, so it reads as missing and its user ' +
  'connects again. The vault secret has probably changed: list the old secret in VAULT_SECRET_PREVIOUS, or in ' +
  'authProvidersVault.keys after the current one, to read such credentials again. Further ones are counted, not logged.';

/**
 * Options of an AuthProvidersVault
 */
export interface AuthProvidersVaultStorageOptions {
  /** Prefix of every key the vault writes (default: 'authproviders:') */
  namespace?: string;
  /** How long a credential without an expiry is kept, in ms (default: 3600000 = 1 hour) */
  defaultCacheTtl?: number;
  /** Secret the encryption key is derived from; without one, the key is random and only this process holds it */
  pepper?: string;
  /** Earlier secrets, which still decrypt the credentials written under them; each one read is encrypted again */
  previousPeppers?: string[];
  /** The secrets in place of `pepper` and `previousPeppers`: the first encrypts, and every one decrypts */
  keys?: AuthProvidersVaultKey[];
  logger?: AuthLogger;
  /** Told of each change `replaceCredential()`, `revokeCredential()`, `revokeAllCredentials()` and `deleteUser()` make */
  onChange?: CredentialChangeListener;
  /** Told by `deleteUser()` to delete the user's credentials too */
  source?: CredentialSource;
  /**
   * How long one refresh of a caller's credential, or one change of them with a credential source, holds its lock at
   * most, in ms (default: 15000): one that stopped never makes the others wait longer
   */
  lockTtl?: number;
  /** The names of the registered providers: `revokeAllCredentials()` and `deleteUser()` look for theirs beside the index */
  knownProviders?: () => string[];
  /**
   * The registered providers of a scope with `connections: true`: `revokeAllUpstream()` and `deleteUser()` ask the
   * credential source (`listConnections()`) for the connections it keeps of each
   */
  connectionProviders?: (scope: CredentialScope) => string[];
  /** Also list credentials by key pattern, to find those kept before the vault indexed them (default: false) */
  legacyKeyScan?: boolean;
  /** Revokes a credential at its upstream provider, before it is deleted here (the providers' `onRevoke`) */
  upstreamRevoker?: CredentialUpstreamRevoker;
  /** `authProvidersVault.onStoreError`: `'fail'` throws `CredentialStoreUnavailableError` on a store error (default: 'reacquire') */
  onStoreError?: 'reacquire' | 'fail';
  /** The store a `CredentialStoreUnavailableError` names (default: 'adapter') */
  storeName?: string;
  /** The issuer of the scope's sign-in, whose user a bare subject (or a principal without tenant or issuer) names */
  userStoreIssuer?: string;
}

/** A lock the vault holds on every instance that shares the store, until released or for `lockTtl` */
export interface CredentialVaultLock {
  release(): Promise<void>;
}

/**
 * Where a caller's credential for a provider and connection is kept: its key, `<vault key>:<name>`, under the caller's
 * vault key, whose index lists its `name` (`<provider>`, or `<provider>:<connection>` for a named connection).
 */
interface CredentialSlot {
  key: string;
  vaultKey: string;
  name: string;
  provider: string;
  connection?: string;
  scope: CredentialScope;
}

/** Where credentials not kept in the vault may be: a credential source, asked by provider, connection and scope. */
export interface CredentialOutsideVault {
  /** The credential kept there for the caller, or null. */
  get(slot: { provider: string; connection?: string; scope: CredentialScope }): Promise<Credential | null>;
  /** The named connections kept there for the caller with a provider that has `connections: true`. */
  connections?(provider: string, scope: CredentialScope): Promise<string[]>;
  /** A failure to read it fails the call, also for a provider without `strictRevoke`. */
  mustAnswer?: boolean;
  /** It rotates its own credentials: its credential is revoked upstream too when it differs from the vault's copy. */
  rotates?: boolean;
}

/**
 * What an upstream revocation saw in each slot it handled, by key: the record it revoked (or could not read and
 * skipped), or null for an empty slot. The local delete that follows deletes only that record, so a credential set
 * meanwhile is never deleted without being revoked upstream.
 */
export type RevokedUpstream = ReadonlyMap<string, string | null>;

/** A caller's credentials of one scope: those under the vault key. */
interface CredentialOwner {
  vaultKey: string;
  scope: CredentialScope;
}

/** How many keys a vault remembers it indexed on a read, before it forgets them all and indexes them again. */
const MAX_INDEXED_ON_READ = 10_000;

/** A credential as stored, encrypted with the key it was written under, so a record copied to another key isn't read */
interface StoredCredential {
  storageKey: string;
  appCredential: AppCredential;
}

function positiveOr(value: number | undefined, fallback: number): number {
  return value !== undefined && value > 0 ? value : fallback;
}

/**
 * A user as their credentials may be kept: under the issuer as given, and as written without and with a slash at its
 * end, since a sign-in provider's is kept as the provider writes it and one a host names without the slash.
 */
function spellingsOf(user: CredentialPrincipal): CredentialPrincipal[] {
  const issuer = normalizeIssuer(user.principalIssuer);
  // With a tenant, the token's `issuer` names the user, exactly as it is
  if (!issuer || user.tenantId !== undefined) return [user];
  const spellings = new Set([user.principalIssuer, issuer, `${issuer}/`]);
  return [...spellings].map((principalIssuer) => ({ ...user, principalIssuer }));
}

/** The credential of a record, when it is valid and not expired; else null. */
function liveCredentialOf(appCredential: AppCredential): Credential | null {
  if (!appCredential.isValid) return null;
  if (appCredential.expiresAt && Date.now() >= appCredential.expiresAt) return null;
  return appCredential.credential;
}

function slotNamed(vaultKey: string, name: string, scope: CredentialScope): CredentialSlot {
  return { key: `${vaultKey}:${name}`, vaultKey, name, scope, ...parseCredentialName(name) };
}

function uniqueProviders(entries: Array<{ slot: { provider: string } }>): string[] {
  return [...new Set(entries.map(({ slot }) => slot.provider))];
}

function stillKeptMessage(providers: string[]): string {
  return `The credentials of ${providers.map((provider) => `"${provider}"`).join(', ')} are still kept after the delete; calling again retries it`;
}

/**
 * AuthProvidersVault - Storage layer for auth provider credentials. Where a method takes a `providerId`, a named
 * connection is given as `<provider>:<connection>` (`credentialNameOf()`); the provider alone is its default connection.
 */
export class AuthProvidersVault {
  private readonly keyRing: CredentialKeyRing;
  private readonly storage: StorageAdapter | NamespacedStorage;
  private readonly namespace: string;
  private readonly defaultCacheTtl: number;
  private readonly logger?: AuthLogger;
  private readonly onChange?: CredentialChangeListener;
  private readonly source?: CredentialSource;
  private readonly knownProviders?: () => string[];
  private readonly connectionProviders?: (scope: CredentialScope) => string[];
  private readonly legacyKeyScan: boolean;
  private readonly upstreamRevoker?: CredentialUpstreamRevoker;
  /** Whether a store error fails the call (`onStoreError: 'fail'`) instead of acquiring the credential again */
  readonly failsOnStoreError: boolean;
  private readonly storeName: string;
  private readonly userStoreIssuer?: string;
  private undecryptable = 0;
  /** How long a lock is held at most, in ms */
  readonly lockTtl: number;
  private reportedNoLock = false;
  /** Set once the store answered that it keeps no sets: credentials are then listed by key pattern */
  private setsUnsupported = false;
  private readonly indexedOnRead = new Set<string>();

  constructor(storage: StorageAdapter | NamespacedStorage, options: AuthProvidersVaultStorageOptions = {}) {
    this.storage = storage;
    this.keyRing = new CredentialKeyRing(options);
    this.namespace = options.namespace ?? 'authproviders:';
    this.defaultCacheTtl = positiveOr(options.defaultCacheTtl, DEFAULT_CREDENTIAL_TTL_MS);
    this.logger = options.logger;
    this.onChange = options.onChange;
    this.source = options.source;
    this.lockTtl = positiveOr(options.lockTtl, DEFAULT_LOCK_TTL_MS);
    this.knownProviders = options.knownProviders;
    this.connectionProviders = options.connectionProviders;
    this.legacyKeyScan = options.legacyKeyScan === true;
    this.upstreamRevoker = options.upstreamRevoker;
    this.failsOnStoreError = options.onStoreError === 'fail';
    this.storeName = options.storeName ?? 'adapter';
    this.userStoreIssuer = options.userStoreIssuer;
  }

  /** The `CredentialStoreUnavailableError` to throw in place of a store error, logged with its error ID. */
  storeFailure(
    error: unknown,
    providerId: string,
    operation: CredentialStoreOperation,
  ): CredentialStoreUnavailableError {
    return credentialStoreFailureOf(error, providerId, this.storeName, operation, this.logger);
  }

  /**
   * Store a credential in the vault, until it expires; one without an expiry for `cacheTtl`, else `defaultCacheTtl`
   *
   * @param sessionId - Current session ID
   * @param providerId - Provider name
   * @param credential - Credential to store
   * @param scope - Credential scope
   * @param userId - User ID (required for user scope)
   * @param cacheTtl - How long to keep a credential without an expiry, in ms
   */
  async storeCredential<T extends Credential>(
    sessionId: string,
    providerId: string,
    credential: T,
    scope: CredentialScope,
    userId?: UserStoreOwner,
    cacheTtl?: number,
  ): Promise<void> {
    if (scope === 'session' && sessionId.startsWith(UNIDENTIFIED_SESSION_PREFIX)) {
      this.logger?.debug(`Not storing credential "${providerId}": the caller has no verified session`);
      return;
    }

    const slot = this.slotOf(sessionId, providerId, scope, userId);

    try {
      await this.write(
        slot,
        this.appCredentialOf(slot.provider, credential),
        positiveOr(cacheTtl, this.defaultCacheTtl),
      );
      this.logger?.debug(`Stored credential "${providerId}" with scope "${scope}"`);
    } catch (error) {
      if (this.failsOnStoreError) throw this.storeFailure(error, slot.provider, 'write');
      logCredentialError(this.logger, `Failed to store credential "${providerId}"`, error);
      throw error;
    }
  }

  /**
   * Store a loaded or refreshed credential only while the vault still keeps what it takes the place of, as `keptStill`
   * tells of the live credential kept now (null for none). On a store with compare-and-set (`setIfEquals` and
   * `expireIfEquals`, `set` with `ifNotExists` when nothing is kept, `deleteIfEquals` for a result already expired)
   * the check and the write are one atomic step; on one without, the record is checked and then written, so a refresh
   * that ends between them can still be replaced. A credential put into an empty slot, or written without
   * compare-and-set, is taken out again when `unchanged` says a lifecycle change (a revoke) landed meanwhile, unless
   * the slot holds another record by then; until it is taken out, a read can still see it.
   *
   * @returns undefined when it was stored; else the live credential the vault keeps instead, or null
   */
  async storeRefreshedCredential<T extends Credential>(
    sessionId: string,
    providerId: string,
    credential: T,
    scope: CredentialScope,
    userId: UserStoreOwner | undefined,
    cacheTtl: number | undefined,
    keptStill: (kept: Credential | null) => boolean,
    unchanged: () => Promise<boolean> = async () => true,
  ): Promise<Credential | null | undefined> {
    if (scope === 'session' && sessionId.startsWith(UNIDENTIFIED_SESSION_PREFIX)) return undefined;
    const slot = this.slotOf(sessionId, providerId, scope, userId);
    const key = slot.key;
    const raw = await this.storage.get(key);
    const opened = raw === null ? undefined : this.keyRing.open<StoredCredential>(raw);
    const kept = opened?.value?.storageKey === key ? liveCredentialOf(opened.value.appCredential) : null;
    if (!keptStill(kept)) return kept;

    const appCredential = this.appCredentialOf(slot.provider, credential);
    const lifetimeMs = positiveOr(cacheTtl, this.defaultCacheTtl);
    const ttlMs = appCredential.expiresAt === undefined ? lifetimeMs : appCredential.expiresAt - Date.now();
    const ttlSeconds = ttlMs > 0 ? Math.min(Math.ceil(ttlMs / 1000), MAX_TTL_SECONDS) : undefined;
    const sealed = this.keyRing.seal({ storageKey: key, appCredential } satisfies StoredCredential);
    if (ttlSeconds !== undefined) await this.indexBeforeWrite(slot, ttlSeconds);
    const swapped = await this.swapIfKept(key, raw, ttlSeconds === undefined ? undefined : { sealed, ttlSeconds });
    if (swapped === undefined) {
      const written = await this.write(slot, appCredential, lifetimeMs);
      if (written === undefined || (await unchanged())) return undefined;
      await this.deleteSlot(slot, written);
      this.logger?.debug(`Not storing the credential "${providerId}": it was changed meanwhile`);
      return this.getCredential(sessionId, providerId, scope, userId);
    }
    if (swapped && raw === null && ttlSeconds !== undefined && !(await unchanged())) {
      await this.storage.deleteIfEquals?.(key, sealed).catch(() => undefined);
      this.logger?.debug(`Not storing the credential "${providerId}": it was revoked meanwhile`);
      return null;
    }
    if (swapped) {
      if (ttlSeconds !== undefined) await this.indexAfterWrite(slot, ttlSeconds);
      return undefined;
    }
    this.logger?.debug(`Not storing the credential "${providerId}": it was changed meanwhile`);
    return this.getCredential(sessionId, providerId, scope, userId);
  }

  /**
   * Keep a credential for the caller in place of the kept one, and report the change as `set` or `rotated`
   *
   * @param change - `type`, the `caller` the change is reported for, and how long to keep a credential without an
   *   expiry (`storedTtl`, in ms; unset, until it is revoked)
   */
  async replaceCredential<T extends Credential>(
    sessionId: string,
    providerId: string,
    credential: T,
    scope: CredentialScope,
    userId: UserStoreOwner | undefined,
    change: { type: 'set' | 'rotated'; caller: CredentialChangeCaller; storedTtl?: number },
  ): Promise<void> {
    const slot = this.slotOf(sessionId, providerId, scope, userId);
    try {
      await this.markChange(slot.vaultKey);
      await this.write(slot, this.appCredentialOf(slot.provider, credential), change.storedTtl);
    } catch (error) {
      if (this.failsOnStoreError) throw this.storeFailure(error, slot.provider, 'write');
      throw error;
    }
    await this.reportChange(change.type, [slot.provider], change.caller, slot.connection);
  }

  /**
   * Delete the caller's kept credential for a provider, and report it as `revoked`. Given what `revokeUpstream()` saw,
   * a credential set since then is kept, and this throws: calling again revokes it upstream too.
   */
  async revokeCredential(
    sessionId: string,
    providerId: string,
    scope: CredentialScope,
    userId: UserStoreOwner | undefined,
    caller: CredentialChangeCaller,
    revokedUpstream?: RevokedUpstream,
  ): Promise<void> {
    const slot = this.slotOf(sessionId, providerId, scope, userId);
    await this.markChange(slot.vaultKey);
    if (!(await this.deleteSlot(slot, this.revokedRecordOf(slot, revokedUpstream)))) {
      throw new CredentialStorageError(stillKeptMessage([providerId]));
    }
    await this.reportChange('revoked', [slot.provider], caller, slot.connection);
  }

  /**
   * Delete every connection of a provider the caller keeps (the default one and each named one), and report them as
   * `revoked`; as {@link revokeCredential} with what `revokeAllUpstream()` saw.
   */
  async revokeConnections(
    sessionId: string,
    provider: string,
    scope: CredentialScope,
    userId: UserStoreOwner | undefined,
    caller: CredentialChangeCaller,
    revokedUpstream?: RevokedUpstream,
  ): Promise<void> {
    const owner: CredentialOwner = { vaultKey: this.buildVaultKey(sessionId, scope, userId), scope };
    const slots = (await this.slotsUnder([owner])).filter((slot) => slot.provider === provider);
    await this.markChange(owner.vaultKey);
    await this.deleteSlotsAndReport(
      [slotNamed(owner.vaultKey, provider, scope), ...slots],
      'revoked',
      caller,
      revokedUpstream,
    );
  }

  /** The named connections of a provider the vault lists for the caller, kept or not. */
  async connectionsOf(
    sessionId: string,
    provider: string,
    scope: CredentialScope,
    userId?: UserStoreOwner,
  ): Promise<string[]> {
    const owner: CredentialOwner = { vaultKey: this.buildVaultKey(sessionId, scope, userId), scope };
    return (await this.slotsUnder([owner])).flatMap((slot) =>
      slot.provider === provider && slot.connection !== undefined ? [slot.connection] : [],
    );
  }

  /**
   * Revoke the caller's kept credential for a provider at its upstream (the provider's `onRevoke`), before
   * `revokeCredential()` deletes it here; one the vault does not keep is taken from `outside` (the credential source).
   * A failure is logged and reported; with `strictRevoke` it is thrown, as it is for a kept one no key decrypts.
   *
   * @returns What it saw, for `revokeCredential()`
   */
  async revokeUpstream(
    sessionId: string,
    providerId: string,
    scope: CredentialScope,
    userId: UserStoreOwner | undefined,
    caller: CredentialChangeCaller,
    outside?: CredentialOutsideVault,
  ): Promise<RevokedUpstream | undefined> {
    return this.revokeKeptUpstream([this.slotOf(sessionId, providerId, scope, userId)], caller, 'revoke', outside);
  }

  /** {@link revokeUpstream} for every credential `revokeAllCredentials()` deletes. */
  async revokeAllUpstream(
    sessionId: string,
    userId: UserStoreOwner | undefined,
    caller: CredentialChangeCaller,
    outside?: CredentialOutsideVault,
  ): Promise<RevokedUpstream | undefined> {
    if (!this.upstreamRevoker) return undefined;
    const owners = this.ownersOf(sessionId, userId);
    const slots = [...(await this.slotsUnder(owners)), ...(await this.slotsOutside(owners, outside))];
    return this.revokeKeptUpstream(slots, caller, 'revoke-all', outside);
  }

  /**
   * Delete every `session` credential of the session and every `user` credential of the user, and report them as
   * `revoked`; `global` credentials stay
   *
   * @returns The providers whose credential was deleted
   */
  async revokeAllCredentials(
    sessionId: string,
    userId: UserStoreOwner | undefined,
    caller: CredentialChangeCaller,
    revokedUpstream?: RevokedUpstream,
  ): Promise<string[]> {
    const owners = this.ownersOf(sessionId, userId);
    await Promise.all(owners.map(({ vaultKey }) => this.markChange(vaultKey)));
    return this.deleteAndReport(owners, 'revoked', caller, revokedUpstream);
  }

  /**
   * Delete every `user` credential of a user, as when their account is deleted, and report it as `user-deleted`. Each
   * provider's `onRevoke` revokes the user's credential upstream first (with a `source` that lists connections, each
   * named connection only the source keeps too), then a `source` with `deleteUser` deletes theirs. A `source` that lists
   * connections but has no `deleteUser` refuses it while it keeps one it could neither hand to `onRevoke` nor delete.
   *
   * @param named - The user: their subject, and the issuer and tenant of their token on a server with `auth.tenant`; a
   * user without a tenant or `principalIssuer` is one of the scope's sign-in (`userStoreIssuer`). `principalIssuer` is
   * the issuer of a token from another issuer than the server's own, or the `iss` a host names a user with in process,
   * with or without a slash at its end.
   * Only this user's credentials are deleted, not those of the same subject at another issuer
   * @returns The providers whose credential was deleted
   */
  async deleteUser(named: CredentialPrincipal): Promise<string[]> {
    const ownIssuer =
      named.tenantId === undefined && named.principalIssuer === undefined ? this.userStoreIssuer : undefined;
    const user = ownIssuer === undefined ? named : { ...named, principalIssuer: ownIssuer };
    const spellings = ownIssuer === undefined ? spellingsOf(user) : [user];
    const names = spellings.map((spelling) => ({
      user: spelling,
      owner: { vaultKey: this.buildVaultKey('', 'user', credentialUserOwner(spelling)), scope: 'user' as const },
    }));
    for (const { user: name } of names) await this.refuseWhereSourceKeepsUser(name);
    const revokedUpstream = this.upstreamRevoker && new Map<string, string | null>();
    const kept: Array<{ name: CredentialPrincipal; outside?: CredentialOutsideVault; slots: CredentialSlot[] }> = [];
    for (const { user: name, owner } of revokedUpstream ? names : []) {
      const outside = this.sourceConnectionsOf(name);
      kept.push({
        name,
        outside,
        slots: [...(await this.slotsUnder([owner])), ...(await this.slotsOutside([owner], outside))],
      });
    }
    // Only once the source listed what it keeps under each name: a listing that fails leaves every credential as it is
    for (const { name, outside, slots } of kept) {
      const revoked = await this.revokeKeptUpstream(slots, { user: name }, 'user-deleted', outside);
      for (const [key, seen] of revoked ?? []) revokedUpstream?.set(key, seen);
    }
    for (const { user: name } of names) await this.source?.deleteUser?.(name);
    const owners = names.map(({ owner }) => owner);
    await Promise.all(owners.map(({ vaultKey }) => this.markChange(vaultKey)));
    return this.deleteAndReport(owners, 'user-deleted', { user }, revokedUpstream);
  }

  /**
   * The mark the last lifecycle change left on a caller's `user` or `session` credentials, or null: a credential loaded
   * while the mark changed is older than the change, and is not kept.
   */
  async changeMark(sessionId: string, scope: CredentialScope, userId?: UserStoreOwner): Promise<string | null> {
    if (scope === 'global' || (scope === 'user' && !userId)) return null;
    return this.storage.get(this.changeMarkKey(this.buildVaultKey(sessionId, scope, userId)));
  }

  /**
   * Take the lock on refreshing the caller's credential of a provider, until released or for `lockTtl`.
   *
   * @returns The lock; null while another refresh holds it; undefined when the store can't take it atomically, or the
   *   caller's credential is not kept, so only this instance's refreshes are one at a time
   */
  async lockRefresh(
    sessionId: string,
    providerId: string,
    scope: CredentialScope,
    userId?: UserStoreOwner,
  ): Promise<CredentialVaultLock | null | undefined> {
    if ((scope === 'user' && !userId) || (scope === 'session' && sessionId.startsWith(UNIDENTIFIED_SESSION_PREFIX))) {
      return undefined;
    }
    return this.takeLock(`${this.buildVaultKey(sessionId, scope, userId)}#refreshing:${providerId}`);
  }

  /**
   * Take the lock on changing the caller's credentials (`set`, `rotate`, `revoke`), kept for the user when there is one,
   * else for the session; as {@link lockRefresh} answers. Writes are not checked against it: a holder that outlives
   * `lockTtl` keeps writing after another took it.
   */
  async lockChanges(sessionId: string, userId?: UserStoreOwner): Promise<CredentialVaultLock | null | undefined> {
    if (!userId && sessionId.startsWith(UNIDENTIFIED_SESSION_PREFIX)) return undefined;
    const vaultKey = userId ? this.buildVaultKey(sessionId, 'user', userId) : this.buildVaultKey(sessionId, 'session');
    return this.takeLock(`${vaultKey}#changing`);
  }

  /**
   * Get a credential from the vault
   *
   * @param sessionId - Current session ID
   * @param providerId - Provider name
   * @param scope - Credential scope
   * @param userId - User ID (required for user scope)
   * @returns Credential or null if not found
   */
  async getCredential<T extends Credential>(
    sessionId: string,
    providerId: string,
    scope: CredentialScope,
    userId?: UserStoreOwner,
  ): Promise<T | null> {
    const slot = this.slotOf(sessionId, providerId, scope, userId);

    try {
      const appCredential = await this.read(slot);

      if (!appCredential) {
        return null;
      }

      if (!appCredential.isValid) {
        this.logger?.debug(`Credential "${providerId}" is marked as invalid`);
        return null;
      }

      if (appCredential.expiresAt && Date.now() >= appCredential.expiresAt) {
        this.logger?.debug(`Credential "${providerId}" has expired`);
        return null;
      }

      return appCredential.credential as T;
    } catch (error) {
      if (this.failsOnStoreError) throw this.storeFailure(error, slot.provider, 'read');
      logCredentialError(this.logger, `Failed to get credential "${providerId}"`, error);
      // Re-throw storage errors so callers can distinguish "not found" from storage failure
      if (error instanceof CredentialStorageError) {
        throw error;
      }
      throw new CredentialStorageError(
        `Storage error while retrieving credential "${providerId}" (${error instanceof Error ? error.name : typeof error})`,
      );
    }
  }

  /**
   * Remove a credential from the vault
   *
   * @param sessionId - Current session ID
   * @param providerId - Provider name
   * @param scope - Credential scope
   * @param userId - User ID (required for user scope)
   */
  async removeCredential(
    sessionId: string,
    providerId: string,
    scope: CredentialScope,
    userId?: UserStoreOwner,
  ): Promise<void> {
    try {
      await this.deleteSlot(this.slotOf(sessionId, providerId, scope, userId));
      this.logger?.debug(`Removed credential "${providerId}"`);
    } catch (error) {
      logCredentialError(this.logger, `Failed to remove credential "${providerId}"`, error);
    }
  }

  /**
   * Invalidate a credential (mark as invalid without removing)
   *
   * @param sessionId - Current session ID
   * @param providerId - Provider name
   * @param scope - Credential scope
   * @param reason - Reason for invalidation
   * @param userId - User ID (required for user scope)
   */
  async invalidateCredential(
    sessionId: string,
    providerId: string,
    scope: CredentialScope,
    reason: string,
    userId?: UserStoreOwner,
  ): Promise<void> {
    const slot = this.slotOf(sessionId, providerId, scope, userId);

    try {
      const appCredential = await this.read(slot);
      if (!appCredential) return;
      await this.write(slot, { ...appCredential, isValid: false, invalidReason: reason }, this.defaultCacheTtl);
      this.logger?.debug(`Invalidated credential "${providerId}": ${reason}`);
    } catch (error) {
      logCredentialError(this.logger, `Failed to invalidate credential "${providerId}"`, error);
    }
  }

  /**
   * Update OAuth credential tokens (for refresh)
   *
   * @param sessionId - Current session ID
   * @param providerId - Provider name
   * @param scope - Credential scope
   * @param tokens - New tokens
   * @param userId - User ID (required for user scope)
   */
  async refreshOAuthCredential(
    sessionId: string,
    providerId: string,
    scope: CredentialScope,
    tokens: { accessToken: string; refreshToken?: string; expiresAt?: number },
    userId?: UserStoreOwner,
  ): Promise<void> {
    const slot = this.slotOf(sessionId, providerId, scope, userId);

    try {
      const appCredential = await this.read(slot);
      if (!appCredential) return;
      const credential = appCredential.credential;
      if (credential.type !== 'oauth' && credential.type !== 'oauth_pkce') return;

      const refreshed: AppCredential = {
        ...appCredential,
        credential: {
          ...credential,
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken ?? credential.refreshToken,
          expiresAt: tokens.expiresAt ?? credential.expiresAt,
        },
        expiresAt: tokens.expiresAt ?? appCredential.expiresAt,
        isValid: true,
        invalidReason: undefined,
      };
      await this.write(slot, refreshed, this.defaultCacheTtl);
      this.logger?.debug(`Refreshed OAuth credential "${providerId}"`);
    } catch (error) {
      logCredentialError(this.logger, `Failed to refresh OAuth credential "${providerId}"`, error);
      throw error;
    }
  }

  /**
   * Get all credentials for a session
   *
   * @param sessionId - Current session ID
   * @param scope - Optional scope filter
   * @param userId - User ID (required for user scope)
   */
  async getAllCredentials(
    sessionId: string,
    scope?: CredentialScope,
    userId?: UserStoreOwner,
  ): Promise<AppCredential[]> {
    const scopes: CredentialScope[] = scope ? [scope] : userId ? ['session', 'user', 'global'] : ['session', 'global'];
    const credentialsPerScope = await Promise.all(
      scopes.map((eachScope) =>
        this.listCredentials({ vaultKey: this.buildVaultKey(sessionId, eachScope, userId), scope: eachScope }),
      ),
    );
    return credentialsPerScope.flat();
  }

  private async listCredentials(owner: CredentialOwner): Promise<AppCredential[]> {
    try {
      const kept = await this.keptIn(await this.slotsUnder([owner]));
      const credentials = await Promise.all(kept.map(({ slot, raw }) => this.openRecord(slot.key, raw)));
      return credentials.flatMap((credential) => (credential ? [credential] : []));
    } catch {
      return [];
    }
  }

  /** Set `key` only when absent, with a TTL, and read back whether this call holds it. */
  private async takeLock(key: string): Promise<CredentialVaultLock | null | undefined> {
    const storage = this.storage;
    const holder = randomUUID();
    const ttlSeconds = Math.max(1, Math.ceil(this.lockTtl / 1000));
    try {
      if (!storage.expireIfEquals) throw new StorageNotSupportedError('expireIfEquals', 'this storage adapter');
      await storage.set(key, holder, { ttlSeconds, ifNotExists: true });
      if (!(await storage.expireIfEquals(key, holder, ttlSeconds))) return null;
    } catch (error) {
      this.reportNoLock(error);
      return undefined;
    }
    return {
      release: async () => {
        await storage.deleteIfEquals?.(key, holder).catch(() => undefined);
      },
    };
  }

  private reportNoLock(error: unknown): void {
    const unsupported = error instanceof StorageNotSupportedError;
    if (unsupported && this.reportedNoLock) return;
    this.reportedNoLock ||= unsupported;
    const reason = unsupported
      ? 'cannot take a lock atomically'
      : `could not take a lock (${error instanceof Error ? error.name : typeof error})`;
    this.logger?.debug(
      `The credentials store ${reason}: credential refreshes and changes run one at a time on this instance only`,
    );
  }

  private async markChange(vaultKey: string): Promise<void> {
    await this.storage.set(this.changeMarkKey(vaultKey), randomUUID(), { ttlSeconds: CHANGE_MARK_TTL_SECONDS });
  }

  /** Beside a caller's credentials, and outside the `<vault key>:*` pattern they are listed by. */
  private changeMarkKey(vaultKey: string): string {
    return `${vaultKey}#changed`;
  }

  /**
   * Delete every credential under the vault keys, then read back what is still kept. The change is reported for every
   * provider it touched, so caches drop them even when a delete failed; a credential still kept throws, and calling
   * again retries it.
   *
   * @returns The providers whose credential was deleted
   */
  private async deleteAndReport(
    owners: CredentialOwner[],
    type: 'revoked' | 'user-deleted',
    caller: CredentialChangeCaller,
    revokedUpstream?: RevokedUpstream,
  ): Promise<string[]> {
    return this.deleteSlotsAndReport(await this.slotsUnder(owners), type, caller, revokedUpstream);
  }

  /** {@link deleteAndReport} for the slots given. */
  private async deleteSlotsAndReport(
    slots: CredentialSlot[],
    type: 'revoked' | 'user-deleted',
    caller: CredentialChangeCaller,
    revokedUpstream: RevokedUpstream | undefined,
  ): Promise<string[]> {
    const kept = await this.keptIn([...new Map(slots.map((slot) => [slot.key, slot])).values()]);
    const deletes = await Promise.allSettled(
      kept.map(({ slot }) => this.deleteSlot(slot, this.revokedRecordOf(slot, revokedUpstream))),
    );
    const touched = uniqueProviders(kept);
    const remaining = uniqueProviders(
      kept.filter((_, index) => {
        const outcome = deletes[index];
        return outcome.status === 'rejected' || !outcome.value;
      }),
    );
    await this.reportChange(type, touched, caller);
    if (remaining.length > 0) throw new CredentialStorageError(stillKeptMessage(remaining));
    return touched;
  }

  /**
   * Run the upstream revocation of every kept credential among the slots, together; a slot the vault keeps nothing in
   * is revoked with the credential `outside` gives for it. Every one is tried; when one with `strictRevoke` failed, or
   * keeps a record no key decrypts, its error is thrown (an AggregateError for several) and nothing is deleted here.
   *
   * @returns What each slot of a provider with `onRevoke` held, for the delete that follows
   */
  private async revokeKeptUpstream(
    slots: CredentialSlot[],
    caller: CredentialChangeCaller,
    reason: CredentialRevokeReason,
    outside?: CredentialOutsideVault,
  ): Promise<RevokedUpstream | undefined> {
    const revoker = this.upstreamRevoker;
    if (!revoker) return undefined;
    const revocable = [...new Map(slots.map((slot) => [slot.key, slot])).values()].filter(({ provider }) =>
      revoker.revokes(provider),
    );
    const kept = new Map((await this.keptIn(revocable)).map(({ slot, raw }) => [slot.key, raw]));
    const seen = new Map<string, string | null>();
    const outcomes = await Promise.allSettled(
      revocable.map(async (slot) => {
        const raw = kept.get(slot.key) ?? null;
        seen.set(slot.key, raw);
        const credential = raw === null ? await this.outsideCredential(slot, outside) : await this.revocable(slot, raw);
        const rotated = raw !== null && outside?.rotates ? await this.outsideCredential(slot, outside) : null;
        const credentials = rotated && !sameCredential(rotated, credential) ? [credential, rotated] : [credential];
        // Both are tried: a vault copy that fails never keeps the source's live one from onRevoke
        const revoked = await Promise.allSettled(
          credentials.flatMap((each) =>
            each
              ? [
                  revoker.revoke({
                    provider: slot.provider,
                    ...(slot.connection !== undefined && { connection: slot.connection }),
                    scope: slot.scope,
                    credential: each,
                    caller,
                    reason,
                  }),
                ]
              : [],
          ),
        );
        return revoked.flatMap((outcome) => (outcome.status === 'rejected' ? [outcome.reason as unknown] : []));
      }),
    );
    const failures = outcomes.flatMap((outcome) =>
      outcome.status === 'rejected' ? [outcome.reason as unknown] : (outcome.value ?? []),
    );
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new AggregateError(
        failures,
        'onRevoke failed for several credentials; none was deleted, and calling again retries',
      );
    }
    return seen;
  }

  /**
   * The credential of a kept record to revoke upstream; with `strictRevoke`, one no key decrypts throws. The record is
   * not encrypted again here: the delete that follows removes exactly the record seen.
   */
  private async revocable(slot: CredentialSlot, raw: string): Promise<Credential | undefined> {
    const record = await this.openRecord(slot.key, raw, { reencrypt: false });
    if (record) return record.credential;
    if (!this.upstreamRevoker?.strict?.(slot.provider)) return undefined;
    const failure = new CredentialProviderFailedError(slot.provider, 'revoke', { name: 'CredentialUnreadable' });
    this.logger?.warn(
      `${failure.message} [${failure.errorId}]: the vault keeps it, but none of its keys decrypts it, so it is not ` +
        'deleted (strictRevoke); list the secret it was written under in authProvidersVault.keys',
    );
    throw failure;
  }

  /** The credential `outside` keeps for a slot; a failure counts for `mustAnswer` or a provider with `strictRevoke`. */
  private async outsideCredential(
    slot: CredentialSlot,
    outside: CredentialOutsideVault | undefined,
  ): Promise<Credential | null> {
    if (!outside) return null;
    const { provider, connection, scope } = slot;
    try {
      return await outside.get({ provider, ...(connection !== undefined && { connection }), scope });
    } catch (error) {
      if (outside.mustAnswer || this.upstreamRevoker?.strict?.(provider)) throw error;
      return null;
    }
  }

  /**
   * The slots of the named connections `outside` keeps for the owners, of each provider with `connections: true`; a
   * failure to list them counts for `mustAnswer` or a provider with `strictRevoke`.
   */
  private async slotsOutside(
    owners: CredentialOwner[],
    outside: CredentialOutsideVault | undefined,
  ): Promise<CredentialSlot[]> {
    const list = outside?.connections?.bind(outside);
    if (!list || !this.connectionProviders) return [];
    const perProvider = owners.flatMap(({ vaultKey, scope }) =>
      (this.connectionProviders?.(scope) ?? []).map(async (provider) => {
        let connections: string[];
        try {
          connections = await list(provider, scope);
        } catch (error) {
          if (outside?.mustAnswer || this.upstreamRevoker?.strict?.(provider)) throw error;
          return [];
        }
        return [...new Set(connections)]
          .filter((connection) => connection !== DEFAULT_CREDENTIAL_CONNECTION && isCredentialConnection(connection))
          .map((connection) => slotNamed(vaultKey, credentialNameOf(provider, connection), scope));
      }),
    );
    return (await Promise.all(perProvider)).flat();
  }

  /** Whether a provider's `onRevoke` revokes its credentials upstream. */
  revokesUpstream(provider: string): boolean {
    return this.upstreamRevoker?.revokes(provider) === true;
  }

  /**
   * Refuse a `deleteUser()` a source without `deleteUser()` can't follow, before anything changes: it lists a named
   * connection of the user whose credential is live, or whose provider's `onRevoke` would revoke it upstream, and could
   * neither hand that credential to `onRevoke` nor delete it.
   */
  private async refuseWhereSourceKeepsUser(principal: CredentialPrincipal): Promise<void> {
    const source = this.source;
    const listConnections = source?.listConnections?.bind(source);
    if (!source || source.deleteUser || !listConnections || !this.connectionProviders) return;
    const ask = <T>(provider: string, asking: () => Promise<T>): Promise<T> =>
      asking().catch((error: unknown) => {
        throw credentialFailureOf(error, provider, 'source', this.logger);
      });
    for (const provider of this.connectionProviders('user')) {
      const request = { provider, scope: 'user' as const, user: principal, sessionId: '' };
      const connections = await ask(provider, () => listConnections(request));
      for (const connection of new Set(connections)) {
        if (connection === DEFAULT_CREDENTIAL_CONNECTION || !isCredentialConnection(connection)) continue;
        const kept = await ask(provider, () => source.get({ ...request, connection }));
        if (isLiveCredential(kept) || (kept && this.revokesUpstream(provider))) {
          throw new CredentialChangeRefusedError(
            provider,
            'deleteUser',
            `authProvidersVault.source keeps its connection "${connection}" and has no deleteUser(), so it would stay live`,
          );
        }
      }
    }
  }

  /**
   * The credential source as `deleteUser()` asks it for the user's named connections and each one's credential: only for
   * a provider whose `onRevoke` takes them, never for a default connection, whose provider may not be the user's own, nor from a source without `deleteUser()`, which
   * would keep a credential revoked upstream.
   */
  private sourceConnectionsOf(principal: CredentialPrincipal): CredentialOutsideVault | undefined {
    const source = this.source;
    const listConnections = source?.listConnections?.bind(source);
    if (!source?.deleteUser || !listConnections) return undefined;
    const ask = <T>(provider: string, asking: () => Promise<T>): Promise<T> =>
      asking().catch((error: unknown) => {
        throw credentialFailureOf(error, provider, 'source', this.logger);
      });
    return {
      mustAnswer: true,
      get: async ({ provider, connection, scope }) =>
        connection === undefined
          ? null
          : ask(provider, () => source.get({ provider, connection, scope, user: principal, sessionId: '' })),
      connections: async (provider, scope) =>
        this.revokesUpstream(provider)
          ? ask(provider, () => listConnections({ provider, scope, user: principal, sessionId: '' }))
          : [],
    };
  }

  /**
   * The record a slot may be deleted as, after an upstream revocation: the one it saw (null for none), for a provider
   * with `onRevoke`; undefined (any) for another provider, or without a revocation.
   */
  private revokedRecordOf(
    slot: CredentialSlot,
    revokedUpstream: RevokedUpstream | undefined,
  ): string | null | undefined {
    if (!revokedUpstream || !this.upstreamRevoker?.revokes(slot.provider)) return undefined;
    return revokedUpstream.get(slot.key) ?? null;
  }

  /** The caller's `session` credentials, and with a user, their `user` ones. */
  private ownersOf(sessionId: string, userId: UserStoreOwner | undefined): CredentialOwner[] {
    const owners: CredentialOwner[] = [{ vaultKey: this.buildVaultKey(sessionId, 'session'), scope: 'session' }];
    if (userId) owners.push({ vaultKey: this.buildVaultKey(sessionId, 'user', userId), scope: 'user' });
    return owners;
  }

  /**
   * Where the owners' credentials may be kept: the providers their index lists and the registered ones; with
   * `legacyKeyScan`, or on a store without sets, also the keys listed by pattern.
   */
  private async slotsUnder(owners: CredentialOwner[]): Promise<CredentialSlot[]> {
    const slotsPerOwner = await Promise.all(
      owners.map(async ({ vaultKey, scope }) => {
        const indexed = await this.withSets((sets) => sets.setMembers(this.indexKey(vaultKey)));
        const scanned =
          indexed === undefined || this.legacyKeyScan
            ? (await this.storage.keys(`${vaultKey}:*`)).map((key) => key.slice(vaultKey.length + 1))
            : [];
        const names = new Set([...(indexed ?? []), ...(this.knownProviders?.() ?? []), ...scanned]);
        return [...names].map((name) => slotNamed(vaultKey, name, scope));
      }),
    );
    return slotsPerOwner.flat();
  }

  /** The slots that keep a record now, with it. */
  private async keptIn(slots: CredentialSlot[]): Promise<Array<{ slot: CredentialSlot; raw: string }>> {
    if (slots.length === 0) return [];
    const raws = await this.storage.mget(slots.map(({ key }) => key));
    return slots.flatMap((slot, index) => {
      const raw = raws[index];
      return raw === null || raw === undefined ? [] : [{ slot, raw }];
    });
  }

  /**
   * Delete a credential, and once it reads back as gone, take it out of its caller's index: whether it is gone. With
   * `expected`, only that record is deleted (null: only an empty slot counts as gone).
   */
  private async deleteSlot(slot: CredentialSlot, expected?: string | null): Promise<boolean> {
    if (expected === undefined) await this.storage.delete(slot.key);
    else if (expected !== null) await this.deleteIfHolds(slot.key, expected);
    this.indexedOnRead.delete(slot.key);
    if (await this.storage.exists(slot.key)) return false;
    await this.withSets((sets) => sets.removeFromSet(this.indexKey(slot.vaultKey), [slot.name])).catch(
      (error: unknown) => logCredentialError(this.logger, 'Failed to update the credential index', error),
    );
    return true;
  }

  /** Delete the key while it holds `expected`; atomically on a store with `deleteIfEquals`. */
  private async deleteIfHolds(key: string, expected: string): Promise<void> {
    if (this.storage.deleteIfEquals) {
      try {
        await this.storage.deleteIfEquals(key, expected);
        return;
      } catch (error) {
        if (!(error instanceof StorageNotSupportedError)) throw error;
      }
    }
    if ((await this.storage.get(key)) === expected) await this.storage.delete(key);
  }

  /**
   * Add a credential about to be written to its caller's index, so revocation always finds it. A failure throws, unless
   * the credential is found without the index (the default connection of a registered provider) and `onStoreError`
   * is not `'fail'`: then it is logged.
   */
  private async indexBeforeWrite(slot: CredentialSlot, ttlSeconds: number | undefined): Promise<void> {
    try {
      await this.withSets((sets) =>
        sets.addToSet(this.indexKey(slot.vaultKey), [slot.name], ttlSeconds === undefined ? undefined : { ttlSeconds }),
      );
    } catch (error) {
      const foundWithoutIndex = slot.connection === undefined && this.knownProviders?.().includes(slot.provider);
      if (this.failsOnStoreError || !foundWithoutIndex) throw error;
      logCredentialError(this.logger, 'Failed to update the credential index', error);
    }
  }

  /**
   * Add a written credential to its caller's index again: a revocation that ran between {@link indexBeforeWrite} and
   * the write found no credential and took it out. A failure is logged: the credential was indexed before the write.
   */
  private async indexAfterWrite(slot: CredentialSlot, ttlSeconds: number | undefined): Promise<void> {
    await this.withSets((sets) =>
      sets.addToSet(this.indexKey(slot.vaultKey), [slot.name], ttlSeconds === undefined ? undefined : { ttlSeconds }),
    ).catch((error: unknown) => logCredentialError(this.logger, 'Failed to update the credential index', error));
  }

  /** Add a credential to its caller's index, which lives as long as it: `ttlSeconds`, or no expiry; `fail` throws. */
  private async index(slot: CredentialSlot, ttlSeconds: number | undefined): Promise<void> {
    await this.withSets((sets) =>
      sets.addToSet(this.indexKey(slot.vaultKey), [slot.name], ttlSeconds === undefined ? undefined : { ttlSeconds }),
    ).catch((error: unknown) => {
      if (this.failsOnStoreError) throw error;
      logCredentialError(this.logger, 'Failed to update the credential index', error);
    });
  }

  /** Index a credential read, once per process, so one kept before the index existed is found too. */
  private async indexOnRead(slot: CredentialSlot): Promise<void> {
    if (this.setsUnsupported || this.indexedOnRead.has(slot.key)) return;
    if (this.indexedOnRead.size >= MAX_INDEXED_ON_READ) this.indexedOnRead.clear();
    try {
      const ttlSeconds = await this.storage.ttl(slot.key);
      if (ttlSeconds === null) return;
      await this.index(slot, ttlSeconds > 0 ? ttlSeconds : undefined);
      this.indexedOnRead.add(slot.key);
    } catch {
      this.logger?.debug('A credential was read, but not indexed');
    }
  }

  /** Run a set operation; undefined when the store keeps no sets, and from then on without asking it. */
  private async withSets<T>(
    use: (sets: Required<Pick<StorageAdapter, 'addToSet' | 'removeFromSet' | 'setMembers'>>) => Promise<T>,
  ): Promise<T | undefined> {
    const storage = this.storage;
    if (this.setsUnsupported || !storage.addToSet || !storage.removeFromSet || !storage.setMembers) {
      this.setsUnsupported = true;
      return undefined;
    }
    try {
      return await use(storage as Required<Pick<StorageAdapter, 'addToSet' | 'removeFromSet' | 'setMembers'>>);
    } catch (error) {
      if (!(error instanceof StorageNotSupportedError)) throw error;
      this.setsUnsupported = true;
      return undefined;
    }
  }

  /** Beside a caller's credentials, and outside the `<vault key>:*` pattern: the names of the credentials they keep. */
  private indexKey(vaultKey: string): string {
    return `${vaultKey}#index`;
  }

  private async reportChange(
    type: CredentialChangeType,
    providers: string[],
    caller: CredentialChangeCaller,
    connection?: string,
  ): Promise<void> {
    await this.onChange?.({ type, providers, ...(connection !== undefined && { connection }), caller, at: Date.now() });
  }

  private appCredentialOf(providerId: string, credential: Credential): AppCredential {
    return {
      appId: this.namespace,
      providerId,
      credential,
      acquiredAt: Date.now(),
      isValid: true,
      expiresAt: extractCredentialExpiry(credential),
    };
  }

  /** How many stored credentials no key of the vault decrypted since it started. */
  get undecryptableCount(): number {
    return this.undecryptable;
  }

  private async read(slot: CredentialSlot): Promise<AppCredential | null> {
    const raw = await this.storage.get(slot.key);
    if (raw === null) return null;
    const record = await this.openRecord(slot.key, raw);
    if (record) await this.indexOnRead(slot);
    return record;
  }

  /** A credential written under an earlier key is encrypted again under the current one, unless it changed meanwhile. */
  private async openRecord(key: string, raw: string, { reencrypt = true } = {}): Promise<AppCredential | null> {
    const opened = this.keyRing.open<StoredCredential>(raw);
    if (!opened) {
      this.noteUndecryptable();
      return null;
    }
    if (opened.value?.storageKey !== key) return null;
    if (!opened.current && reencrypt) await this.reencrypt(key, raw, opened.value);
    return opened.value.appCredential;
  }

  private async reencrypt(key: string, raw: string, record: StoredCredential): Promise<void> {
    try {
      const ttlSeconds = await this.storage.ttl(key);
      if (ttlSeconds === null) return;
      const swapped = await this.setIfUnchanged(key, raw, this.keyRing.seal(record));
      if (swapped && ttlSeconds > 0) await this.storage.expire(key, ttlSeconds);
    } catch {
      this.logger?.debug('A credential written under an earlier vault key was read, but not encrypted again');
    }
  }

  /**
   * Replace what the key holds with `next` (or, without one, delete it) only while it still holds `raw` (or nothing):
   * whether it did, or undefined when the store can't tell atomically.
   */
  private async swapIfKept(
    key: string,
    raw: string | null,
    next: { sealed: string; ttlSeconds: number } | undefined,
  ): Promise<boolean | undefined> {
    const storage = this.storage;
    try {
      if (!next) {
        if (raw === null) return true;
        return storage.deleteIfEquals ? await storage.deleteIfEquals(key, raw) : undefined;
      }
      const { sealed, ttlSeconds } = next;
      if (raw === null) {
        await storage.set(key, sealed, { ttlSeconds, ifNotExists: true });
        return (await storage.get(key)) === sealed;
      }
      if (!storage.setIfEquals || !storage.expireIfEquals) return undefined;
      if (!(await storage.setIfEquals(key, raw, sealed))) return false;
      await storage.expireIfEquals(key, sealed, ttlSeconds);
      return true;
    } catch (error) {
      if (error instanceof StorageNotSupportedError) return undefined;
      throw error;
    }
  }

  /**
   * Swaps only while the key still holds `expected`. A store without compare-and-set is left as it is: a plain write
   * could replace a credential changed since the read, and the record still reads under its earlier key.
   */
  private async setIfUnchanged(key: string, expected: string, value: string): Promise<boolean> {
    if (!this.storage.setIfEquals) return false;
    try {
      return await this.storage.setIfEquals(key, expected, value);
    } catch (error) {
      if (error instanceof StorageNotSupportedError) return false;
      throw error;
    }
  }

  private noteUndecryptable(): void {
    this.undecryptable += 1;
    if (this.undecryptable === 1) this.logger?.warn(UNDECRYPTABLE_WARNING);
  }

  /**
   * Writes until the credential expires, else for `lifetimeMs`, else with no expiry, and indexes it for as long; an
   * expired one is deleted.
   *
   * @returns the record it wrote, or undefined when it deleted
   */
  private async write(
    slot: CredentialSlot,
    appCredential: AppCredential,
    lifetimeMs: number | undefined,
  ): Promise<string | undefined> {
    const ttlMs = appCredential.expiresAt === undefined ? lifetimeMs : appCredential.expiresAt - Date.now();

    if (ttlMs !== undefined && ttlMs <= 0) {
      await this.deleteSlot(slot);
      return undefined;
    }

    const sealed = this.keyRing.seal({ storageKey: slot.key, appCredential } satisfies StoredCredential);
    const ttlSeconds = ttlMs === undefined ? undefined : Math.min(Math.ceil(ttlMs / 1000), MAX_TTL_SECONDS);
    await this.indexBeforeWrite(slot, ttlSeconds);
    if (ttlSeconds === undefined) await this.storage.set(slot.key, sealed);
    else await this.storage.set(slot.key, sealed, { ttlSeconds });
    await this.indexAfterWrite(slot, ttlSeconds);
    return sealed;
  }

  private slotOf(
    sessionId: string,
    providerId: string,
    scope: CredentialScope,
    userId?: UserStoreOwner,
  ): CredentialSlot {
    return slotNamed(this.buildVaultKey(sessionId, scope, userId), providerId, scope);
  }

  /**
   * Build vault key based on scope; user and session ids are hashed, so no id can reach into another's keys
   *
   * Key patterns:
   * - global: `authproviders:global`
   * - user: `authproviders:user:{sha256(userId)}`; a user qualified by issuer or tenant:
   *   `authproviders:q:user:{sha256(qualified key)}`
   * - session: `authproviders:session:{sha256(sessionId)}`
   */
  /** A bare subject names a user of the scope's sign-in (`userStoreIssuer`), when the scope has one. */
  private ownerOf(userId: UserStoreOwner): UserStoreOwner {
    return typeof userId === 'string' && this.userStoreIssuer
      ? credentialUserOwner({ sub: userId, principalIssuer: this.userStoreIssuer })
      : userId;
  }

  private buildVaultKey(sessionId: string, scope: CredentialScope, userId?: UserStoreOwner): string {
    switch (scope) {
      case 'global':
        return `${this.namespace}global`;
      case 'user':
        if (!userId) {
          throw new AuthInvalidInputError(
            `userId is required for user-scoped credentials (namespace: ${this.namespace})`,
          );
        }
        return `${this.namespace}${userStoreKeyPart(this.ownerOf(userId), 'user:', sha256Hex)}`;
      case 'session':
        return `${this.namespace}session:${sha256Hex(sessionId)}`;
      default: {
        // Exhaustive check - will cause compile error if new scope is added
        const _exhaustive: never = scope;
        throw new AuthInvalidInputError(`Unknown credential scope: ${_exhaustive}`);
      }
    }
  }
}

/**
 * DI Token for AuthProvidersVault
 */
export const AUTH_PROVIDERS_VAULT = Symbol.for('frontmcp:AUTH_PROVIDERS_VAULT') as Token<AuthProvidersVault>;
