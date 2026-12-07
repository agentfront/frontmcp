import { Reference } from '@frontmcp/sdk';

import type { RememberAccessor } from './providers/remember-accessor.provider';
import type { RememberEraser } from './providers/remember-eraser.provider';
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
 * DI token for the server-side eraser: `this.get(RememberEraserToken).eraseOwner({ userId })` deletes everything a
 * user (or a session) stored, for account deletion and privacy requests.
 */
export const RememberEraserToken: Reference<RememberEraser> = Symbol(
  'plugin:remember:eraser',
) as Reference<RememberEraser>;
