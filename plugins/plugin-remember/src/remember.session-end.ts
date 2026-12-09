import type { FrontMcpLogger, ScopeEntry } from '@frontmcp/sdk';
import { escapeGlob } from '@frontmcp/utils';

import { encodeKeyPart, STORAGE_LAYOUT_VERSION } from './providers/remember-accessor.provider';
import type { RememberStoreInterface } from './providers/remember-store.interface';

/**
 * Delete the session- and tool-scoped memory kept under `sessionId`: the memory of a session that ended.
 *
 * Session memory is `<keyPrefix>v2:session:<id>:<key>` and tool memory `<keyPrefix>v2:tool:<tool>:<id>:<key>`,
 * where each id and tool name is encoded so it holds no `:`. A key is deleted only when its id component is
 * exactly this session's, so a memory key of another session that happens to contain the id is left alone.
 *
 * @returns How many entries were deleted.
 */
export async function eraseSessionMemory(
  store: RememberStoreInterface,
  keyPrefix: string,
  sessionId: string,
): Promise<number> {
  const id = encodeKeyPart(sessionId);
  const sessionPrefix = `${keyPrefix}${STORAGE_LAYOUT_VERSION}:session:${id}:`;
  const toolPrefix = `${keyPrefix}${STORAGE_LAYOUT_VERSION}:tool:`;
  const literal = (prefix: string) => keyPrefix + escapeGlob(prefix.slice(keyPrefix.length));

  const [sessionKeys, toolKeys] = await Promise.all([
    store.keys(`${literal(sessionPrefix)}*`),
    store.keys(`${literal(toolPrefix)}*:${escapeGlob(id)}:*`),
  ]);
  const doomed = [
    ...sessionKeys.filter((key) => key.startsWith(sessionPrefix)),
    ...toolKeys.filter((key) => {
      if (!key.startsWith(toolPrefix)) return false;
      const [, toolSessionId] = key.slice(toolPrefix.length).split(':', 2);
      return toolSessionId === id;
    }),
  ];
  await Promise.all(doomed.map((key) => store.delete(key)));
  return doomed.length;
}

/**
 * Deletes a session's Remember memory when the session ends (DELETE, or its stored session found
 * deleted), so an `initialize` that opens the same session id again does not find it.
 */
export class RememberSessionEnd {
  private unsubscribe?: () => void;

  constructor(
    private readonly store: RememberStoreInterface,
    private readonly keyPrefix: string,
    private readonly scope: Pick<ScopeEntry, 'notifications'>,
    private readonly logger?: Pick<FrontMcpLogger, 'warn' | 'verbose'>,
  ) {}

  /** Starts listening once the server is ready: the scope's notification service is built after the plugins. */
  onReady(): void {
    this.unsubscribe ??= this.scope.notifications.onSessionEnd((sessionId) => this.erase(sessionId));
  }

  onShutdown(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  async erase(sessionId: string): Promise<void> {
    try {
      const erased = await eraseSessionMemory(this.store, this.keyPrefix, sessionId);
      if (erased > 0) {
        this.logger?.verbose(`Deleted ${erased} memory entries of ended session ${sessionId.slice(0, 20)}...`);
      }
    } catch (error) {
      this.logger?.warn(
        `Could not delete the memory of ended session ${sessionId.slice(0, 20)}...: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
