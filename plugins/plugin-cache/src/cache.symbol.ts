import { Token } from '@frontmcp/sdk';

import type { CacheAccessor } from './cache.accessor';
import { CacheStoreInterface } from './cache.types';

export const CacheStoreToken: Token<CacheStoreInterface> = Symbol('plugin:cache:store');

export const CacheAccessorToken: Token<CacheAccessor> = Symbol('plugin:cache:accessor');
