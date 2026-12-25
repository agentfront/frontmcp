import type { CredentialChangeEvent, FrontMcpLogger } from '@frontmcp/sdk';

import { callerGenerationKey, identifyCaller, identitiesOfUser, type CallerSource } from './cache.keys';
import type { CacheStoreInterface } from './cache.types';

/**
 * Invalidates the cache entries of a caller whose `authProviders` credentials were set, rotated, revoked or deleted, as
 * `{ caller: 'current' }` does, on every instance that shares the store. It fails closed: until the store renews the
 * caller's generation (a store without generations never does), this instance neither reads nor stores their entries,
 * and each of their calls tries the renewal again.
 */
export class CredentialChangeInvalidation {
  /** The caller generations a change still has to renew, each with the number of the last change that asked. */
  private readonly pending = new Map<string, number>();
  private changes = 0;

  /**
   * @param currentCaller - The caller of the request the change is made in, if any
   * @param generationTtl - How long a renewed generation is kept, in seconds, or undefined for no expiry
   */
  constructor(
    private readonly store: CacheStoreInterface,
    private readonly currentCaller: () => CallerSource | undefined,
    private readonly generationTtl: () => number | undefined,
    private readonly logger: FrontMcpLogger,
    /** The issuers a user named without one may be kept under: the server's own, and direct calls'. */
    private readonly ownIssuers: () => readonly string[] = () => [],
  ) {}

  /** Invalidate the entries of the callers a change is about. */
  readonly onChange = async (event: CredentialChangeEvent): Promise<void> => {
    const change = ++this.changes;
    for (const identity of identitiesOfChange(event, this.currentCaller(), this.ownIssuers())) {
      this.pending.set(callerGenerationKey(identity), change);
    }
    await this.renewPending();
  };

  /** Whether a call of this caller may read and store cache entries: no change of theirs waits for a renewal. */
  async allows(...callerIdentities: readonly string[]): Promise<boolean> {
    if (!callerIdentities.some((identity) => this.pending.has(callerGenerationKey(identity)))) return true;
    return this.renewPending();
  }

  /** Renew every pending generation; true when none is left. */
  private async renewPending(): Promise<boolean> {
    if (this.pending.size === 0) return true;
    const renewing = [...this.pending];
    const generationKeys = renewing.map(([key]) => key);
    try {
      if (!this.store.renewGenerations) throw new Error('the cache store keeps no generations');
      await this.store.renewGenerations(generationKeys, this.generationTtl());
      // A change that came while this renewal ran needs a renewal of its own
      for (const [key, change] of renewing) if (this.pending.get(key) === change) this.pending.delete(key);
      return !generationKeys.some((key) => this.pending.has(key));
    } catch (error) {
      this.logger.warn(
        `CachePlugin could not invalidate the entries of ${generationKeys.length} caller(s) whose authProviders ` +
          `credentials changed, so it skips the cache for them until it can: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }
}

/**
 * The identities whose entries a change invalidates: the one the caller of the request making it has, and the ones
 * of the user and of the session it names, whose other callers have the session's credentials too. `deleteUser()` runs
 * outside the user's requests, so only the user it names counts.
 */
function identitiesOfChange(
  event: CredentialChangeEvent,
  caller: CallerSource | undefined,
  ownIssuers: readonly string[],
): string[] {
  const requester = event.type === 'user-deleted' || !caller ? undefined : identifyCaller(caller);
  const { user, sessionId } = event.caller;
  const named = user ? identitiesOfNamedUser(user, ownIssuers) : [];
  if (sessionId) named.push(`session:${sessionId}`);
  return [...new Set([...(requester ? [requester.invalidatedWith[0]] : []), ...named])];
}

/**
 * The identities of a user a change names. One named by subject alone may have signed in with a token of the server's
 * own issuer, or through direct calls: their identities under each of those issuers count too.
 */
function identitiesOfNamedUser(
  user: NonNullable<CredentialChangeEvent['caller']['user']>,
  ownIssuers: readonly string[],
): string[] {
  if (user.issuer !== undefined || user.principalIssuer !== undefined) return identitiesOfUser(user);
  return [identitiesOfUser(user), ...ownIssuers.map((issuer) => identitiesOfUser({ ...user, issuer }))].flat();
}
