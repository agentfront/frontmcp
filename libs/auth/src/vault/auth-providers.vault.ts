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
import { AuthInvalidInputError, CredentialStorageError } from '../errors/auth-internal.errors';
import { normalizeIssuer } from '../jwks/jwks.utils';
import type { AppCredential, Credential } from '../session';
import { issuerSubjectKey, issuerTenantSubjectKey } from '../utils/issuer-subject-key';
import { qualifiedUser, userStoreKeyPart, type UserStoreOwner } from '../utils/user-store-owner';
import type {
  AuthProvidersVaultKey,
  CredentialChangeCaller,
  CredentialChangeListener,
  CredentialChangeType,
  CredentialPrincipal,
  CredentialScope,
  CredentialSource,
} from './auth-providers.types';
import { logCredentialError } from './credential-error-log';
import { extractCredentialExpiry } from './credential-helpers';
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
}

/** A lock the vault holds on every instance that shares the store, until released or for `lockTtl` */
export interface CredentialVaultLock {
  release(): Promise<void>;
}

/** A credential as stored, encrypted with the key it was written under, so a record copied to another key isn't read */
interface StoredCredential {
  storageKey: string;
  appCredential: AppCredential;
}

function positiveOr(value: number | undefined, fallback: number): number {
  return value !== undefined && value > 0 ? value : fallback;
}

/**
 * Who a user's `user` credentials belong to: with a tenant, the user qualified by issuer, tenant and subject; for a token
 * of another issuer than the server's own, the user qualified by that issuer and the subject. Else the bare subject, as
 * before. A qualified user's credentials are kept apart from every bare subject's.
 */
export function credentialUserOwner({ sub, issuer, tenantId, principalIssuer }: CredentialPrincipal): UserStoreOwner {
  // An issuer that gave no name (`''`) is `:<sub>`, or `..<tenant>:<sub>` with a tenant, which no other key is
  const isNameless = principalIssuer === '';
  if (tenantId !== undefined) {
    const key = issuerTenantSubjectKey(issuer ?? '', tenantId, sub);
    return qualifiedUser(sub, isNameless ? `.${key}` : key);
  }
  if (principalIssuer === undefined) return sub;
  return qualifiedUser(sub, isNameless ? `:${sub}` : issuerSubjectKey(principalIssuer, sub));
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

function uniqueProviders(entries: Array<{ provider: string }>): string[] {
  return [...new Set(entries.map(({ provider }) => provider))];
}

function stillKeptMessage(providers: string[]): string {
  return `The credentials of ${providers.map((provider) => `"${provider}"`).join(', ')} are still kept after the delete; calling again retries it`;
}

/**
 * AuthProvidersVault - Storage layer for auth provider credentials
 */
export class AuthProvidersVault {
  private readonly keyRing: CredentialKeyRing;
  private readonly storage: StorageAdapter | NamespacedStorage;
  private readonly namespace: string;
  private readonly defaultCacheTtl: number;
  private readonly logger?: AuthLogger;
  private readonly onChange?: CredentialChangeListener;
  private readonly source?: CredentialSource;
  private undecryptable = 0;
  /** How long a lock is held at most, in ms */
  readonly lockTtl: number;
  private reportedNoLock = false;

  constructor(storage: StorageAdapter | NamespacedStorage, options: AuthProvidersVaultStorageOptions = {}) {
    this.storage = storage;
    this.keyRing = new CredentialKeyRing(options);
    this.namespace = options.namespace ?? 'authproviders:';
    this.defaultCacheTtl = positiveOr(options.defaultCacheTtl, DEFAULT_CREDENTIAL_TTL_MS);
    this.logger = options.logger;
    this.onChange = options.onChange;
    this.source = options.source;
    this.lockTtl = positiveOr(options.lockTtl, DEFAULT_LOCK_TTL_MS);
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

    const key = this.credentialKey(sessionId, providerId, scope, userId);

    try {
      await this.write(key, this.appCredentialOf(providerId, credential), positiveOr(cacheTtl, this.defaultCacheTtl));
      this.logger?.debug(`Stored credential "${providerId}" with scope "${scope}"`);
    } catch (error) {
      logCredentialError(this.logger, `Failed to store credential "${providerId}"`, error);
      throw error;
    }
  }

  /**
   * Store a refreshed credential only while the vault still keeps the one it was refreshed from, as `keptStill` tells
   * of the live credential kept now (null for none). On a store with compare-and-set (`setIfEquals` and
   * `expireIfEquals`, `set` with `ifNotExists` when nothing is kept, `deleteIfEquals` for a result already expired)
   * the check and the write are one atomic step; on one without, the record is checked and then written, so a refresh
   * that ends between them can still be replaced. A credential put into an empty slot is taken out again when
   * `unchanged` says a lifecycle change (a revoke) landed meanwhile; until then, a read can still see it.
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
    const key = this.credentialKey(sessionId, providerId, scope, userId);
    const raw = await this.storage.get(key);
    const opened = raw === null ? undefined : this.keyRing.open<StoredCredential>(raw);
    const kept = opened?.value?.storageKey === key ? liveCredentialOf(opened.value.appCredential) : null;
    if (!keptStill(kept)) return kept;

    const appCredential = this.appCredentialOf(providerId, credential);
    const lifetimeMs = positiveOr(cacheTtl, this.defaultCacheTtl);
    const ttlMs = appCredential.expiresAt === undefined ? lifetimeMs : appCredential.expiresAt - Date.now();
    const ttlSeconds = ttlMs > 0 ? Math.min(Math.ceil(ttlMs / 1000), MAX_TTL_SECONDS) : undefined;
    const sealed = this.keyRing.seal({ storageKey: key, appCredential } satisfies StoredCredential);
    const swapped = await this.swapIfKept(key, raw, ttlSeconds === undefined ? undefined : { sealed, ttlSeconds });
    if (swapped === undefined) {
      await this.write(key, appCredential, lifetimeMs);
      return undefined;
    }
    if (swapped && raw === null && ttlSeconds !== undefined && !(await unchanged())) {
      await this.storage.deleteIfEquals?.(key, sealed).catch(() => undefined);
      this.logger?.debug(`Not storing the refreshed credential "${providerId}": it was revoked meanwhile`);
      return null;
    }
    if (swapped) return undefined;
    this.logger?.debug(`Not storing the refreshed credential "${providerId}": it was changed meanwhile`);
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
    const key = this.credentialKey(sessionId, providerId, scope, userId);
    await this.markChange(this.buildVaultKey(sessionId, scope, userId));
    await this.write(key, this.appCredentialOf(providerId, credential), change.storedTtl);
    await this.reportChange(change.type, [providerId], change.caller);
  }

  /**
   * Delete the caller's kept credential for a provider, and report it as `revoked`
   */
  async revokeCredential(
    sessionId: string,
    providerId: string,
    scope: CredentialScope,
    userId: UserStoreOwner | undefined,
    caller: CredentialChangeCaller,
  ): Promise<void> {
    await this.markChange(this.buildVaultKey(sessionId, scope, userId));
    const key = this.credentialKey(sessionId, providerId, scope, userId);
    await this.storage.delete(key);
    if (await this.storage.exists(key)) throw new CredentialStorageError(stillKeptMessage([providerId]));
    await this.reportChange('revoked', [providerId], caller);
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
  ): Promise<string[]> {
    const vaultKeys = [this.buildVaultKey(sessionId, 'session')];
    if (userId) vaultKeys.push(this.buildVaultKey(sessionId, 'user', userId));
    await Promise.all(vaultKeys.map((vaultKey) => this.markChange(vaultKey)));
    return this.deleteAndReport(vaultKeys, 'revoked', caller);
  }

  /**
   * Delete every `user` credential of a user, as when their account is deleted, and report it as `user-deleted`; a
   * `source` with `deleteUser` deletes theirs first
   *
   * @param user - The user: their subject, and the issuer and tenant of their token on a server with `auth.tenant`.
   * `principalIssuer` is the issuer of a token from another issuer than the server's own, or the `iss` a host names a user
   * with in process, with or without a slash at its end; `''` for a token without an `iss`. Only this user's credentials
   * are deleted, not those of the same subject at another issuer
   * @returns The providers whose credential was deleted
   */
  async deleteUser(user: CredentialPrincipal): Promise<string[]> {
    const spellings = spellingsOf(user);
    const vaultKeys = spellings.map((spelling) => this.buildVaultKey('', 'user', credentialUserOwner(spelling)));
    for (const [index, spelling] of spellings.entries()) {
      try {
        await this.source?.deleteUser?.(spelling);
      } catch (error) {
        // A source may refuse a user it does not know, as the one the caller did not write it is asked for too
        if (index === 0 || (await this.credentialsUnder([vaultKeys[index]])).length > 0) throw error;
        this.logger?.warn(`authProvidersVault.source refused deleteUser() for issuer "${spelling.principalIssuer}"`);
      }
    }
    await Promise.all(vaultKeys.map((vaultKey) => this.markChange(vaultKey)));
    return this.deleteAndReport(vaultKeys, 'user-deleted', { user });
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
    const key = this.credentialKey(sessionId, providerId, scope, userId);

    try {
      const appCredential = await this.read(key);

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
      logCredentialError(this.logger, `Failed to get credential "${providerId}"`, error);
      // Re-throw storage errors so callers can distinguish "not found" from storage failure
      if (error instanceof CredentialStorageError) {
        throw error;
      }
      throw new CredentialStorageError(
        `Storage error while retrieving credential "${providerId}": ${error instanceof Error ? error.message : String(error)}`,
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
    const key = this.credentialKey(sessionId, providerId, scope, userId);

    try {
      await this.storage.delete(key);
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
    const key = this.credentialKey(sessionId, providerId, scope, userId);

    try {
      const appCredential = await this.read(key);
      if (!appCredential) return;
      await this.write(key, { ...appCredential, isValid: false, invalidReason: reason }, this.defaultCacheTtl);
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
    const key = this.credentialKey(sessionId, providerId, scope, userId);

    try {
      const appCredential = await this.read(key);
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
      await this.write(key, refreshed, this.defaultCacheTtl);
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
    if (scope) {
      return this.listCredentials(this.buildVaultKey(sessionId, scope, userId));
    }

    const scopes: CredentialScope[] = userId ? ['session', 'user', 'global'] : ['session', 'global'];
    const credentialsPerScope = await Promise.all(
      scopes.map((eachScope) => this.listCredentials(this.buildVaultKey(sessionId, eachScope, userId))),
    );
    return credentialsPerScope.flat();
  }

  private async listCredentials(vaultKey: string): Promise<AppCredential[]> {
    try {
      const keys = await this.storage.keys(`${vaultKey}:*`);
      if (keys.length === 0) return [];
      const raws = await this.storage.mget(keys);
      const credentials = await Promise.all(
        raws.map((raw, index) => (raw === null ? null : this.openRecord(keys[index], raw))),
      );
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
    vaultKeys: string[],
    type: 'revoked' | 'user-deleted',
    caller: CredentialChangeCaller,
  ): Promise<string[]> {
    const listed = await this.credentialsUnder(vaultKeys);
    await Promise.allSettled(listed.map(({ key }) => this.storage.delete(key)));
    const left = await this.credentialsUnder(vaultKeys).catch(() => listed);
    const leftKeys = new Set(left.map(({ key }) => key));
    const touched = uniqueProviders(listed);
    const remaining = uniqueProviders(listed.filter(({ key }) => leftKeys.has(key)));
    await this.reportChange(type, touched, caller);
    if (remaining.length > 0) throw new CredentialStorageError(stillKeptMessage(remaining));
    return touched;
  }

  private async credentialsUnder(vaultKeys: string[]): Promise<Array<{ key: string; provider: string }>> {
    const keysPerVaultKey = await Promise.all(
      vaultKeys.map(async (vaultKey) =>
        (await this.storage.keys(`${vaultKey}:*`)).map((key) => ({
          key,
          provider: key.slice(vaultKey.length + 1),
        })),
      ),
    );
    return keysPerVaultKey.flat();
  }

  private async reportChange(
    type: CredentialChangeType,
    providers: string[],
    caller: CredentialChangeCaller,
  ): Promise<void> {
    await this.onChange?.({ type, providers, caller, at: Date.now() });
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

  private async read(key: string): Promise<AppCredential | null> {
    const raw = await this.storage.get(key);
    return raw === null ? null : this.openRecord(key, raw);
  }

  /** A credential written under an earlier key is encrypted again under the current one, unless it changed meanwhile. */
  private async openRecord(key: string, raw: string): Promise<AppCredential | null> {
    const opened = this.keyRing.open<StoredCredential>(raw);
    if (!opened) {
      this.noteUndecryptable();
      return null;
    }
    if (opened.value?.storageKey !== key) return null;
    if (!opened.current) await this.reencrypt(key, raw, opened.value);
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

  /** Writes until the credential expires, else for `lifetimeMs`, else with no expiry; an expired one is deleted. */
  private async write(key: string, appCredential: AppCredential, lifetimeMs: number | undefined): Promise<void> {
    const ttlMs = appCredential.expiresAt === undefined ? lifetimeMs : appCredential.expiresAt - Date.now();

    if (ttlMs !== undefined && ttlMs <= 0) {
      await this.storage.delete(key);
      return;
    }

    const sealed = this.keyRing.seal({ storageKey: key, appCredential } satisfies StoredCredential);
    if (ttlMs === undefined) {
      await this.storage.set(key, sealed);
      return;
    }
    await this.storage.set(key, sealed, { ttlSeconds: Math.min(Math.ceil(ttlMs / 1000), MAX_TTL_SECONDS) });
  }

  private credentialKey(
    sessionId: string,
    providerId: string,
    scope: CredentialScope,
    userId?: UserStoreOwner,
  ): string {
    return `${this.buildVaultKey(sessionId, scope, userId)}:${providerId}`;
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
        return `${this.namespace}${userStoreKeyPart(userId, 'user:', sha256Hex)}`;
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
