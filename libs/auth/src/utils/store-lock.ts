import { randomUUID, StorageNotSupportedError, type NamespacedStorage, type StorageAdapter } from '@frontmcp/utils';

/** How long a lock holds by default when its holder does not release it. */
export const DEFAULT_LOCK_TTL_MS = 15_000;

/** How long an upstream provider may take to renew its tokens. */
export const PROVIDER_RENEWAL_TIMEOUT_MS = 30_000;

/** How long the lock on such a renewal holds: past the provider's time, so nobody else spends the same refresh token. */
export const RENEWAL_LOCK_TTL_MS = PROVIDER_RENEWAL_TIMEOUT_MS + 15_000;

/** How long a wait for a lock lasts at most before it looks again, in ms. */
const MAX_LOCK_POLL_MS = 250;

/** A lock held on every instance that shares the store, until released or for its TTL. */
export interface StoreLock {
  release(): Promise<void>;
}

/**
 * Set `key` only when absent, with a TTL, and check in the same store whether this call holds it.
 *
 * @returns The lock; null while another holder has it
 * @throws StorageNotSupportedError when the store cannot take a lock atomically
 */
export async function takeStoreLock(
  storage: StorageAdapter | NamespacedStorage,
  key: string,
  ttlMs: number,
): Promise<StoreLock | null> {
  if (!storage.expireIfEquals) throw new StorageNotSupportedError('expireIfEquals', 'this storage adapter');
  const holder = randomUUID();
  const ttlSeconds = Math.max(1, Math.ceil(ttlMs / 1000));
  await storage.set(key, holder, { ttlSeconds, ifNotExists: true });
  if (!(await storage.expireIfEquals(key, holder, ttlSeconds))) return null;
  return {
    release: async () => {
      await storage.deleteIfEquals?.(key, holder).catch(() => undefined);
    },
  };
}

/**
 * Run `work` holding the lock `take` takes, waiting while another holder has it (null); `meanwhile` may answer instead
 * after each wait. The lock lapses after `ttlMs`, so a holder that stopped blocks no longer; after twice that, or when
 * no lock can be taken (undefined), `work` runs without it.
 */
export async function withStoreLock<R>(
  take: () => Promise<StoreLock | null | undefined>,
  ttlMs: number,
  work: () => Promise<R>,
  meanwhile?: () => Promise<R | null>,
): Promise<R> {
  const giveUpAt = Date.now() + 2 * ttlMs;
  for (let attempt = 0; ; attempt++) {
    const lock = await take();
    if (lock !== null || Date.now() >= giveUpAt) {
      try {
        return await work();
      } finally {
        await lock?.release();
      }
    }
    const pollMs = Math.min(25 * 2 ** attempt, MAX_LOCK_POLL_MS);
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    const answer = await meanwhile?.();
    if (answer) return answer;
  }
}
