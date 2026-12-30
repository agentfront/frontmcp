import { type StorageAdapter } from '@frontmcp/utils';

import { type FrontMcpLogger } from '../common';

/** Where a store keeps the `info.name` of the server that started on it last. */
const LAST_SERVER_KEY = 'store-server';

export function sharedStoreWarning(serverName: string, otherServerName: string): string {
  return (
    `This server ("${serverName}") uses a store that the server "${otherServerName}" used before it. Servers of one ` +
    'store share tool approvals, stored credentials and secrets, sessions, and the tasks of a signed-in caller. Set ' +
    'future: { storesPerServer: true } on each of them to give each its own space, or give each its own database, ' +
    'file or key prefix; 2.0 keeps them apart by default. storesPerServer: false keeps them shared without this ' +
    'message. If the server was only renamed, there is nothing to do.'
  );
}

/** Warn when the store was last used by a server of another name; one that is alone on its store never sees it. */
export async function warnIfStoreIsShared(options: {
  storage: StorageAdapter;
  serverName: string;
  logger: FrontMcpLogger;
}): Promise<void> {
  const { storage, serverName, logger } = options;
  try {
    const lastServerName = await storage.get(LAST_SERVER_KEY);
    if (lastServerName === serverName) return;
    await storage.set(LAST_SERVER_KEY, serverName);
    if (lastServerName) logger.warn(sharedStoreWarning(serverName, lastServerName));
  } catch (error) {
    logger.debug('Could not check whether another server uses the store', { error: String(error) });
  }
}
