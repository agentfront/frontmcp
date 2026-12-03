import { Token } from '@frontmcp/sdk';

import type { CacheAccessor } from './cache.accessor';
import type { CredentialChangeInvalidation } from './cache.credential-changes';
import { CacheStoreInterface } from './cache.types';

export const CacheStoreToken: Token<CacheStoreInterface> = Symbol('plugin:cache:store');

export const CacheAccessorToken: Token<CacheAccessor> = Symbol('plugin:cache:accessor');

/** Built at startup to log the 1.x defaults the options keep that 2.0 changes. */
export const CacheNoticesToken: Token<void> = Symbol('plugin:cache:notices');

/** Built at startup to drop a caller's entries when their `authProviders` credentials change; undefined when nothing listens. */
export const CacheCredentialChangesToken: Token<CredentialChangeInvalidation | undefined> = Symbol(
  'plugin:cache:credential-changes',
);
