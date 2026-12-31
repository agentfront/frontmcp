import type { RememberIndexEntry } from './remember-owner-index';

/** How long an instance goes on with the earlier values it listed for an owner. */
export const EARLIER_INDEX_MS = 60_000;

interface ListedIndex {
  entries: RememberIndexEntry[];
  listedAt: number;
}

/** What was listed on each store, by the prefix of the owner's own index entries, oldest first. */
const listedIndexes = new WeakMap<object, Map<string, ListedIndex>>();

/** The index entries under the earlier prefix last listed for an owner; undefined when that is too long ago. */
export function cachedEarlierIndex(store: object, ownerKey: string, now: number): RememberIndexEntry[] | undefined {
  const listed = listedIndexes.get(store)?.get(ownerKey);
  return listed && now - listed.listedAt < EARLIER_INDEX_MS ? listed.entries : undefined;
}

/** Keeps what was listed for an owner, and drops what is too old. */
export function keepEarlierIndex(store: object, ownerKey: string, entries: RememberIndexEntry[], now: number): void {
  const indexes = listedIndexes.get(store) ?? new Map<string, ListedIndex>();
  listedIndexes.set(store, indexes);
  indexes.delete(ownerKey);
  indexes.set(ownerKey, { entries, listedAt: now });
  for (const [key, { listedAt }] of indexes) {
    if (now - listedAt < EARLIER_INDEX_MS) break;
    indexes.delete(key);
  }
}
