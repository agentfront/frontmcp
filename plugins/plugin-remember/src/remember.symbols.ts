import { Reference } from '@frontmcp/sdk';

import type { RememberAccessor } from './providers/remember-accessor.provider';
import type { RememberEraser } from './providers/remember-eraser.provider';
import type { RememberReindex } from './providers/remember-reindex';
import type { RememberStoreInterface } from './providers/remember-store.interface';
import type { RememberPluginOptions } from './remember.types';

/**
 * DI token for the underlying storage provider.
 */
export const RememberStoreToken: Reference<RememberStoreInterface> = Symbol(
  'plugin:remember:store',
) as Reference<RememberStoreInterface>;

/**
 * DI token for the plugin configuration.
 */
export const RememberConfigToken: Reference<RememberPluginOptions> = Symbol(
  'plugin:remember:config',
) as Reference<RememberPluginOptions>;

/**
 * DI token for the context-scoped RememberAccessor.
 * Use this to access remember functionality in tools and agents.
 *
 * @example
 * ```typescript
 * class MyTool extends ToolContext {
 *   async execute(input) {
 *     const remember = this.get(RememberAccessorToken);
 *     await remember.set('key', 'value');
 *   }
 * }
 * ```
 */
export const RememberAccessorToken: Reference<RememberAccessor> = Symbol(
  'plugin:remember:accessor',
) as Reference<RememberAccessor>;

/**
 * DI token for the server-side eraser, for account deletion and privacy requests:
 * `this.get(RememberEraserToken).eraseOwner({ userId, issuer, tenant })` deletes everything a user stored, with the
 * `iss` and tenant its tokens carry; `eraseOwner({ authInfo: this.getAuthInfo() })` keys the caller exactly as the
 * accessor does; `eraseOwner({ sessionId })` deletes one session.
 */
export const RememberEraserToken: Reference<RememberEraser> = Symbol(
  'plugin:remember:eraser',
) as Reference<RememberEraser>;

/**
 * DI token for the reindex of values stored before 2.0: `await this.get(RememberReindexToken).reindex()` writes the
 * owner index entries they lack, as the `reindex` option's duty does, and resolves to what it did.
 */
export const RememberReindexToken: Reference<RememberReindex> = Symbol(
  'plugin:remember:reindex',
) as Reference<RememberReindex>;
