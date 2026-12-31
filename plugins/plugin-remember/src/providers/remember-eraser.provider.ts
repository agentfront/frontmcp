import { type OnSessionEnd } from '@frontmcp/sdk';

import { RememberIdentityError } from '../remember.errors';
import type { RememberOwner, RememberScope, RememberServerOptions } from '../remember.types';
import { signedInIdentityOf, userIdentity, verifiedSessionIdOf, type RememberAuthInfo } from './remember-identity';
import {
  encodeKeyPart,
  keysUnder,
  leftKey,
  ownerIndex,
  ownerIndexKey,
  STORAGE_LAYOUT_VERSION,
  type RememberIndexEntry,
} from './remember-owner-index';
import type { RememberStoreInterface } from './remember-store.interface';

/** Whose values to erase: the owner key values are indexed under, and the identities that name its storage. */
export interface RememberErasure {
  owner: string;
  userIdentity?: string;
  sessionIdentities: string[];
  scope?: Exclude<RememberScope, 'global'>;
}

/**
 * The erasure of the caller an auth info names, keyed as the accessor keys it: the signed-in user (with the token's
 * issuer and the caller's tenant) and its verified session, else the verified session. Undefined for neither.
 */
export function callerErasure(authInfo: RememberAuthInfo | undefined): RememberErasure | undefined {
  const userIdentity = signedInIdentityOf(authInfo);
  const sessionId = verifiedSessionIdOf(authInfo);
  const sessionIdentities = [sessionId, userIdentity && `stateless-user:${userIdentity}`].filter(
    (identity): identity is string => typeof identity === 'string',
  );
  if (userIdentity) return { owner: `user:${userIdentity}`, userIdentity, sessionIdentities };
  return sessionId ? { owner: `session:${sessionId}`, sessionIdentities } : undefined;
}

/**
 * The erasures of a server-side owner: a user (by issuer, tenant and subject), a caller's auth info, or a session. A
 * user's issuer counts with and without a slash at its end, as a host may write it in another way than the tokens.
 */
export function erasuresOf(owner: RememberOwner): RememberErasure[] {
  if ('sessionId' in owner) return [{ owner: `session:${owner.sessionId}`, sessionIdentities: [owner.sessionId] }];
  if ('authInfo' in owner) {
    const erasure = callerErasure(owner.authInfo);
    if (!erasure) {
      throw new RememberIdentityError(
        'Remember cannot erase for an auth info with neither a signed-in user nor a verified session.',
      );
    }
    return [erasure];
  }
  const { userId, issuer, tenant } = owner;
  const otherSpelling = issuer && (issuer.endsWith('/') ? issuer.slice(0, -1) : `${issuer}/`);
  const issuers = otherSpelling ? [issuer, otherSpelling] : [issuer];
  return issuers.map((spelling) => {
    const identity = userIdentity(userId, spelling, tenant);
    return { owner: `user:${identity}`, userIdentity: identity, sessionIdentities: [`stateless-user:${identity}`] };
  });
}

/**
 * Erases what one owner stored, in every scope but `global`: the values its index lists (session values a signed-in
 * user stored under a session id included), and the values its user and session identities name. For account
 * deletion and privacy requests.
 *
 * User memory is keyed by the token's issuer and the caller's tenant as well as the user id, so name all three:
 * `eraseOwner({ userId, issuer, tenant })`, or pass the caller's auth info, `eraseOwner({ authInfo })`, to key it
 * exactly as the accessor did. For tokens without an `iss`, the issuer is `''`. A user id alone matches only a user a
 * host names in process without an issuer or a tenant.
 *
 * Session and tool values live under a session id. A signed-in user's are found by the owner index, which 2.0
 * writes beside each value; values stored before it, or before the caller signed in, are not indexed: erase
 * them with `eraseOwner({ sessionId })`, or let their TTL expire them.
 *
 * When a session ends (its client sends DELETE, or it is ended through another instance), the session memory kept
 * under its id is erased: see {@link RememberEraser.eraseSession}.
 */
export class RememberEraser implements OnSessionEnd {
  private readonly keyPrefix: string;
  /** Erases the values under the earlier prefix, with this server's marks that they no longer count. */
  private readonly earlier: RememberEraser | undefined;

  constructor(
    private readonly store: RememberStoreInterface,
    config: Pick<RememberServerOptions, 'keyPrefix' | 'earlierKeyPrefix'>,
    private readonly marksPrefix?: string,
  ) {
    this.keyPrefix = config.keyPrefix ?? 'remember:';
    this.earlier =
      config.earlierKeyPrefix === undefined
        ? undefined
        : new RememberEraser(store, { keyPrefix: config.earlierKeyPrefix }, this.keyPrefix);
  }

  /**
   * Erase every value `owner` stored under this server's prefix and before 2.0; resolves to how many values were
   * deleted. Servers with another prefix on the store keep theirs: call it at each of them.
   */
  async eraseOwner(owner: RememberOwner): Promise<number> {
    let erased = 0;
    for (const erasure of erasuresOf(owner)) erased += await this.erase(erasure);
    return erased;
  }

  /** Erases the session memory of a session that ended. */
  async onSessionEnd(sessionId: string): Promise<void> {
    await this.eraseSession(sessionId);
  }

  /**
   * Erase the `session` scope values kept under one session id, and their owner index entries under any owner (a
   * signed-in user's session values are indexed under the user). Resolves to how many values were deleted.
   */
  async eraseSession(sessionId: string): Promise<number> {
    const erasedEarlier = (await this.earlier?.eraseSession(sessionId)) ?? 0;
    const sessionPrefix = `${this.keyPrefix}${STORAGE_LAYOUT_VERSION}:session:${encodeKeyPart(sessionId)}:`;
    const ownersPrefix = `${this.keyPrefix}${STORAGE_LAYOUT_VERSION}:owner:`;
    const encodedSessionPrefix = encodeKeyPart(sessionPrefix);
    // A session id can run to hundreds of characters, past what one glob may hold: the owner index keys are listed
    // and matched here. An index key is `<owners prefix><encoded owner>:<encoded value key>`; the encoded owner holds
    // no `:`.
    const [valueKeys, indexCandidates] = await Promise.all([
      this.valueKeysUnder(sessionPrefix),
      keysUnder(this.store, this.keyPrefix, ownersPrefix),
    ]);
    const indexKeys = indexCandidates.filter((indexKey) => {
      const rest = indexKey.slice(ownersPrefix.length);
      return rest.slice(rest.indexOf(':') + 1).startsWith(encodedSessionPrefix);
    });
    if (valueKeys.length === 0 && indexKeys.length === 0) return erasedEarlier;
    return (await this.deleteValues(valueKeys, indexKeys)) + erasedEarlier;
  }

  /** The keys of the values under `prefix`, and those a mark names whose value another server has erased. */
  private async valueKeysUnder(prefix: string): Promise<string[]> {
    const keys = await keysUnder(this.store, this.keyPrefix, prefix);
    const { marksPrefix } = this;
    if (marksPrefix === undefined) return keys;
    const marks = await keysUnder(this.store, marksPrefix, leftKey(marksPrefix, prefix));
    const encodedKeysAt = leftKey(marksPrefix, '').length;
    return [...new Set([...keys, ...marks.map((mark) => decodeURIComponent(mark.slice(encodedKeysAt)))])];
  }

  /** Deletes values and their index entries, and then the marks of the values; resolves to how many values there were. */
  private async deleteValues(valueKeys: string[], indexKeys: string[]): Promise<number> {
    const existing = await Promise.all(valueKeys.map((key) => this.store.exists(key)));
    await Promise.all([...valueKeys, ...indexKeys].map((key) => this.store.delete(key)));
    const { marksPrefix } = this;
    if (marksPrefix !== undefined) {
      await Promise.all(valueKeys.map((key) => this.store.delete(leftKey(marksPrefix, key))));
    }
    return existing.filter(Boolean).length;
  }

  /** Erase the values an erasure names; resolves to how many values were deleted. */
  async erase(erasure: RememberErasure): Promise<number> {
    const erasedEarlier = (await this.earlier?.erase(erasure)) ?? 0;
    const index = await ownerIndex(this.store, this.keyPrefix, erasure.owner);
    const indexed = [...index].filter(([, entry]) => matchesScope(entry, erasure.scope));
    const valueKeys = new Set([...indexed.map(([, entry]) => entry.key), ...(await this.namedKeys(erasure))]);
    const indexKeys = new Set([
      ...indexed.map(([indexKey]) => indexKey),
      ...[...valueKeys].map((key) => ownerIndexKey(this.keyPrefix, erasure.owner, key)),
    ]);

    return (await this.deleteValues([...valueKeys], [...indexKeys])) + erasedEarlier;
  }

  /** The value keys the erasure's identities name, found by prefix. */
  private async namedKeys({ userIdentity, sessionIdentities, scope }: RememberErasure): Promise<string[]> {
    const base = `${this.keyPrefix}${STORAGE_LAYOUT_VERSION}:`;
    const prefixes: string[] = [];
    if (userIdentity && (!scope || scope === 'user')) prefixes.push(`${base}user:${encodeKeyPart(userIdentity)}:`);
    if (!scope || scope === 'session') {
      prefixes.push(...sessionIdentities.map((identity) => `${base}session:${encodeKeyPart(identity)}:`));
    }
    const found = await Promise.all(prefixes.map((prefix) => this.valueKeysUnder(prefix)));
    const toolKeys = !scope || scope === 'tool' ? await this.toolKeys(sessionIdentities) : [];
    return [...found.flat(), ...toolKeys];
  }

  /** Tool-scoped keys (`<prefix>v2:tool:<tool>:<identity>:<key>`) whose identity is one of `identities`. */
  private async toolKeys(identities: string[]): Promise<string[]> {
    const toolBase = `${this.keyPrefix}${STORAGE_LAYOUT_VERSION}:tool:`;
    const encoded = new Set(identities.map(encodeKeyPart));
    return (await this.valueKeysUnder(toolBase)).filter((key) => {
      const [, identity] = key.slice(toolBase.length).split(':');
      return identity !== undefined && encoded.has(identity);
    });
  }
}

function matchesScope(entry: RememberIndexEntry, scope: RememberErasure['scope']): boolean {
  return !scope || entry.scope === scope;
}
