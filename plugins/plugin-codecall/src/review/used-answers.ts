import {
  MemoryStorageAdapter,
  randomUUID,
  sha256Hex,
  StorageNotSupportedError,
  type NamespacedStorage,
} from '@frontmcp/utils';

/** The shortest time to live Cloudflare KV takes. */
const KV_MIN_TTL_SECONDS = 60;

/** How long after a write Cloudflare KV may refuse the next one to the same key, which it takes about once a second. */
const KV_WRITE_INTERVAL_MS = 1_100;

/**
 * The answers of a person that came with a client's retry (protocol 2026-07-28), in shared storage: each counts for one
 * request, however often the client sends it, and is noted while it could count.
 *
 * Cloudflare KV has no conditional writes: there the note is read, then written. Requests at the same moment, or at a
 * location KV has not spread the note to yet, may each use the answer.
 */
export class UsedAnswers {
  constructor(private readonly storage: NamespacedStorage) {}

  /**
   * Uses the answer to the question `key`, which counts until `countsUntil` (epoch ms): the claim of the one request that
   * used it first, and undefined for any other. Fails where the storage fails, or is a memory store at its `maxEntries`,
   * which would drop another entry for the note.
   */
  async use(key: string, countsUntil: number): Promise<string | undefined> {
    const { root } = this.storage;
    if (root instanceof MemoryStorageAdapter) {
      const { size, maxEntries } = root.getStats();
      if (maxEntries > 0 && size >= maxEntries) throw new RangeError('The memory store is full');
    }
    const usedKey = usedKeyOf(key);
    const claim = randomUUID();
    const ttlSeconds = Math.max(1, Math.ceil((countsUntil - Date.now()) / 1000));
    try {
      await this.storage.set(usedKey, claim, { ifNotExists: true, ttlSeconds });
    } catch (error: unknown) {
      if (!hasNoConditionalWrites(error)) throw error;
      if ((await this.storage.get(usedKey)) !== null) return undefined;
      await this.storage.set(usedKey, claim, { ttlSeconds: Math.max(KV_MIN_TTL_SECONDS, ttlSeconds) });
      // Not read back: KV may still answer that there is no note
      return claim;
    }
    return (await this.storage.get(usedKey)) === claim ? claim : undefined;
  }

  /** Gives an answer back that `claim` used: the client's next retry brings it again. */
  async giveBack(key: string, claim: string): Promise<void> {
    const usedKey = usedKeyOf(key);
    try {
      await this.storage.deleteIfEquals(usedKey, claim);
    } catch (error: unknown) {
      if (!hasNoConditionalWrites(error)) throw error;
      // KV may not show this request's own note yet
      const noted = await this.storage.get(usedKey);
      if (noted !== null && noted !== claim) return;
      await this.storage.delete(usedKey).catch(async () => {
        await new Promise((resolve) => setTimeout(resolve, KV_WRITE_INTERVAL_MS));
        await this.storage.delete(usedKey);
      });
    }
  }
}

function hasNoConditionalWrites(error: unknown): boolean {
  return error instanceof StorageNotSupportedError;
}

/** A `.` keeps the note apart from every budget's keys, whose names have none. */
function usedKeyOf(key: string): string {
  return `answer.used:${sha256Hex(key)}`;
}
