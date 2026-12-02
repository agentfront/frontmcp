import type { CredentialChangeEvent, CredentialChangeListener } from '@frontmcp/sdk';

import { callerGenerationKey, callerIdentityOf, identitiesOfUser, type CallerSource } from './cache.keys';
import type { CacheStoreInterface } from './cache.types';

/**
 * Invalidates the cache entries of a caller whose `authProviders` credentials were set, rotated, revoked or deleted, as
 * `{ caller: 'current' }` does, on every instance that shares the store.
 *
 * @param currentCaller - The caller of the request the change is made in, if any
 * @param generationTtl - How long a renewed generation is kept, in seconds, or undefined for no expiry
 */
export function invalidateOnCredentialChange(
  store: CacheStoreInterface,
  currentCaller: () => CallerSource | undefined,
  generationTtl: () => number | undefined,
): CredentialChangeListener {
  return async (event) => {
    const identities = identitiesOfChange(event, currentCaller());
    if (identities.length > 0) await store.renewGenerations?.(identities.map(callerGenerationKey), generationTtl());
  };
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
