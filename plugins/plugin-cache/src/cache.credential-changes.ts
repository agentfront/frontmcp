import type { CredentialChangeEvent, FrontMcpLogger } from '@frontmcp/sdk';

import { callerGenerationKey, callerIdentityOf, identitiesOfUser, type CallerSource } from './cache.keys';
import type { CacheStoreInterface } from './cache.types';

/**
 * Invalidates the cache entries of a caller whose `authProviders` credentials were set, rotated, revoked or deleted, as
 * `{ caller: 'current' }` does, on every instance that shares the store. It fails closed: until the store renews the
 * caller's generation (a store without generations never does), this instance neither reads nor stores their entries,
 * and each of their calls tries the renewal again.
 */
export class CredentialChangeInvalidation {
  /** The caller generations a change still has to renew. */
  private readonly pending = new Set<string>();

  /**
   * @param currentCaller - The caller of the request the change is made in, if any
   * @param generationTtl - How long a renewed generation is kept, in seconds, or undefined for no expiry
   */
  constructor(
    private readonly store: CacheStoreInterface,
    private readonly currentCaller: () => CallerSource | undefined,
    private readonly generationTtl: () => number | undefined,
    private readonly logger: FrontMcpLogger,
  ) {}

  /** Invalidate the entries of the callers a change is about. */
  readonly onChange = async (event: CredentialChangeEvent): Promise<void> => {
    for (const identity of identitiesOfChange(event, this.currentCaller()))
      this.pending.add(callerGenerationKey(identity));
    await this.renewPending();
  };

  /** Whether a call of this caller may read and store cache entries: no change of theirs waits for a renewal. */
  async allows(callerIdentity: string | undefined): Promise<boolean> {
    if (callerIdentity === undefined || !this.pending.has(callerGenerationKey(callerIdentity))) return true;
    return this.renewPending();
  }

  /** Renew every pending generation; true when none is left. */
  private async renewPending(): Promise<boolean> {
    if (this.pending.size === 0) return true;
    const generationKeys = [...this.pending];
    try {
      if (!this.store.renewGenerations) throw new Error('the cache store keeps no generations');
      await this.store.renewGenerations(generationKeys, this.generationTtl());
      for (const key of generationKeys) this.pending.delete(key);
      return true;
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
 * The identities whose entries a change invalidates: the identity the request making it is cached under, and the ones
 * of the user it names. `deleteUser()` runs outside the user's requests, so only the user it names counts.
 */
function identitiesOfChange(event: CredentialChangeEvent, caller: CallerSource | undefined): string[] {
  const requestIdentity = event.type === 'user-deleted' || !caller ? undefined : callerIdentityOf(caller);
  const { user, sessionId } = event.caller;
  const named = user ? identitiesOfUser(user) : sessionId ? [`session:${sessionId}`] : [];
  return [...new Set([...(requestIdentity ? [requestIdentity] : []), ...named])];
}
