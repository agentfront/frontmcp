import type { CredentialChangeEvent, FrontMcpLogger } from '@frontmcp/sdk';
import { trimTrailing } from '@frontmcp/utils';

import { callerGenerationKey, identifyCaller, identitiesOfUser, type CallerSource } from './cache.keys';
import { PausedRetry, StoreOutages } from './cache.store-outage';
import type { CacheStoreInterface } from './cache.types';

/**
 * Invalidates the cache entries of a caller whose `authProviders` credentials were set, rotated, revoked or deleted, as
 * `{ caller: 'current' }` does, on every instance that shares the store. It fails closed: until the store renews the
 * caller's generation (a store without generations never does), this instance neither reads nor stores their entries,
 * and their calls try the renewal again, one at a time and with a pause after a try that failed.
 */
export class CredentialChangeInvalidation {
  /** The caller generations a change still has to renew, each with the number of the last change that asked. */
  private readonly pending = new Map<string, number>();
  private changes = 0;
  private readonly outages: StoreOutages;
  private readonly retry = new PausedRetry();

  /**
   * @param currentCaller - The caller of the request the change is made in, if any
   * @param generationTtl - How long a renewed generation is kept, in seconds, or undefined for no expiry
   */
  constructor(
    private readonly store: CacheStoreInterface,
    private readonly currentCaller: () => CallerSource | undefined,
    private readonly generationTtl: () => number | undefined,
    logger: FrontMcpLogger,
    /** The issuers a user named without one may be kept under: the server's own, direct calls' and a page's. */
    private readonly ownIssuers: () => readonly string[] = () => [],
  ) {
    this.outages = new StoreOutages((message, details) => logger.warn(message, details));
  }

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
    const waits = () => callerIdentities.some((identity) => this.pending.has(callerGenerationKey(identity)));
    if (waits()) await this.retry.attempt(() => this.renewPending());
    return !waits();
  }

  /** Renew every pending generation; whether the store took them. */
  private async renewPending(): Promise<boolean> {
    if (this.pending.size === 0) return true;
    const renewing = [...this.pending];
    const generationKeys = renewing.map(([key]) => key);
    try {
      if (!this.store.renewGenerations) throw new Error('the cache store keeps no generations');
      await this.store.renewGenerations(generationKeys, this.generationTtl());
      // A change that came while this renewal ran needs a renewal of its own
      for (const [key, change] of renewing) if (this.pending.get(key) === change) this.pending.delete(key);
      this.outages.worked('credentials');
      return true;
    } catch (error) {
      this.outages.failed('credentials', error);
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
 * The identities of a user a change names. One of the server's own, named by subject alone or with one of its issuers,
 * may have signed in with a token of that issuer, be one a host names without any, or make direct calls: their
 * identities under each of these count.
 */
function identitiesOfNamedUser(
  user: NonNullable<CredentialChangeEvent['caller']['user']>,
  ownIssuers: readonly string[],
): string[] {
  const { sub, tenantId } = user;
  const named = user.issuer || user.principalIssuer;
  const isOwn = named === undefined || ownIssuers.some((own) => trimTrailing(own, '/') === trimTrailing(named, '/'));
  if (!isOwn) return identitiesOfUser(user);
  return [undefined, ...ownIssuers].flatMap((issuer) => identitiesOfUser({ sub, tenantId, issuer }));
}
