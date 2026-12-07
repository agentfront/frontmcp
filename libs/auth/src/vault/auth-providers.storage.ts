import { internalZ as z } from '@frontmcp/lazy-zod';
import { UpstashStorageAdapter, vercelKvRemovedMessage, type StorageAdapter } from '@frontmcp/utils';

import { tokenStorageSqliteSchema } from '../options/shared.schemas';
import { createTokenStorageAdapter } from '../session/token-storage.factory';
import { redisConfigSchema } from '../session/transport-session.types';
import type { AuthProvidersVaultStorage } from './auth-providers.types';

const restKvSchema = z.object({
  url: z.string().min(1).optional(),
  token: z.string().min(1).optional(),
  keyPrefix: z.string().optional(),
});

const vaultStorageAdapterSchema = z.custom<StorageAdapter>(
  (value) =>
    typeof value === 'object' &&
    value !== null &&
    ['connect', 'get', 'set', 'delete', 'keys'].every(
      (method) => typeof (value as Record<string, unknown>)[method] === 'function',
    ),
  { message: 'authProvidersVault.storage.adapter must implement StorageAdapter from @frontmcp/utils' },
);

const VERCEL_KV_VAULT_REMOVED = vercelKvRemovedMessage(
  'authProvidersVault.storage.vercelKv',
  '{ upstash: { url, token } }',
);

function namesVercelKv(input: unknown): boolean {
  return typeof input === 'object' && input !== null && 'vercelKv' in input;
}

/** `authProvidersVault.storage` in full, checked when the vault connects it, so a server without it never loads this. */
export const authProvidersVaultStorageSchema = z.union(
  [
    z.literal('memory'),
    z.object({ redis: redisConfigSchema }).strict(),
    z.object({ upstash: restKvSchema.extend({ enablePubSub: z.boolean().optional() }) }).strict(),
    z.object({ sqlite: tokenStorageSqliteSchema }).strict(),
    z.object({ adapter: vaultStorageAdapterSchema }).strict(),
  ],
  { error: (issue) => (namesVercelKv(issue.input) ? VERCEL_KV_VAULT_REMOVED : undefined) },
);

/** The connected store `authProvidersVault.storage` names, and whether the server closes it (not a given adapter). */
export interface ConnectedVaultStorage {
  storage: StorageAdapter;
  ownedByServer: boolean;
}

/**
 * Check, create and connect the store `authProvidersVault.storage` names.
 */
export async function connectAuthProvidersVaultStorage(
  config: AuthProvidersVaultStorage,
): Promise<ConnectedVaultStorage> {
  const storage = authProvidersVaultStorageSchema.parse(config) as AuthProvidersVaultStorage;
  if (typeof storage === 'object' && 'upstash' in storage) {
    return connected(new UpstashStorageAdapter(storage.upstash));
  }
  const adapter = await createTokenStorageAdapter(storage);
  return { storage: adapter, ownedByServer: !(typeof storage === 'object' && 'adapter' in storage) };
}

async function connected(storage: StorageAdapter): Promise<ConnectedVaultStorage> {
  await storage.connect();
  return { storage, ownedByServer: true };
}
