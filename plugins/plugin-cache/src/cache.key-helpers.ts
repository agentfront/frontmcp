import { appGrantOf, type ToolContext } from '@frontmcp/sdk';
import { sha256Hex } from '@frontmcp/utils';

import { keyByArguments } from './cache.keys';
import type { CacheKeyBy } from './cache.types';

/**
 * `keyBy` that keeps entries apart by what the caller was granted: a hash of their scopes, roles and permissions, and
 * of the apps their token names (`auth.incrementalAuth`), so a result computed under broader access is not served under
 * narrower access. The default key adds it in 2.0 (#1644).
 */
export function keyByGrants(ctx: ToolContext): string {
  const { scopes, roles, permissions } = ctx.auth;
  const apps = appGrantOf(ctx.scope?.auth?.options, ctx.authInfo);
  return sha256Hex(
    JSON.stringify({
      scopes: [...scopes].sort(),
      roles: [...roles].sort(),
      permissions: [...permissions].sort(),
      ...(apps && { apps: [...apps].sort() }),
    }),
  );
}

/**
 * `keyBy` that keeps entries apart by the credential `provider` gives the caller (`this.authProviders`), such as one of
 * several connected accounts: a hash of the credential, never the credential itself. A new credential misses the
 * entries the old one made, and a caller without one is not cached.
 */
export function keyByCredential(provider: string): CacheKeyBy {
  return async (ctx) => {
    const resolved = await ctx.authProviders.get(provider);
    return resolved ? sha256Hex(JSON.stringify(keyByArguments(resolved.credential))) : undefined;
  };
}
