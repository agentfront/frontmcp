import { UpstashStorageAdapter, VercelKvStorageAdapter, type StorageAdapter } from '@frontmcp/utils';

import { createTokenStorageAdapter } from '../session/token-storage.factory';
import type { AuthProvidersVaultStorage } from './auth-providers.types';

/** The connected store `authProvidersVault.storage` names, and whether the server closes it (not a given adapter). */
export interface ConnectedVaultStorage {
  storage: StorageAdapter;
  ownedByServer: boolean;
}

/**
 * Create and connect the store `authProvidersVault.storage` names.
 */
export async function connectAuthProvidersVaultStorage(
  config: AuthProvidersVaultStorage,
): Promise<ConnectedVaultStorage> {
  if (typeof config === 'object' && 'vercelKv' in config) {
    return connected(new VercelKvStorageAdapter(config.vercelKv));
  }
  if (typeof config === 'object' && 'upstash' in config) {
    return connected(new UpstashStorageAdapter(config.upstash));
  }
  const storage = await createTokenStorageAdapter(config);
  return { storage, ownedByServer: !(typeof config === 'object' && 'adapter' in config) };
}

async function connected(storage: StorageAdapter): Promise<ConnectedVaultStorage> {
  await storage.connect();
  return { storage, ownedByServer: true };
}
