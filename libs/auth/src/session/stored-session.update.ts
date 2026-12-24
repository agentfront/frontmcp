import type { StorageAdapter } from '@frontmcp/utils';

/** How often a change is made again because another write came first, before it is given up. */
const MAX_ATTEMPTS = 100;

/** A text to store, and how long; without `ttlSeconds` it stays until it is deleted. */
export interface TextToStore {
  text: string;
  ttlSeconds?: number;
}

/**
 * Replace the text kept under `key` with what `change` makes of it, in one step: when another write came first,
 * `change` is asked again, with the text that is kept then. Resolves to false when none is kept, or `change` gives none.
 */
export async function updateStoredText(
  storage: Pick<StorageAdapter, 'get'> & Required<Pick<StorageAdapter, 'setIfEquals'>>,
  key: string,
  change: (text: string) => Promise<TextToStore | undefined>,
): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const kept = await storage.get(key);
    const next = kept ? await change(kept) : undefined;
    if (!kept || !next) return false;
    if (await storage.setIfEquals(key, kept, next.text, { ttlSeconds: next.ttlSeconds })) return true;
  }
  throw new Error(`The stored session was changed ${MAX_ATTEMPTS} times while this change was made`);
}
