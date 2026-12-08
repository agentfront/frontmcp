import { escapeGlob } from '@frontmcp/utils';

import type { RememberScope } from '../remember.types';
import type { RememberStoreInterface } from './remember-store.interface';

/** Layout segment of the scopes that moved in the GHSA-h6f4-jg8x-38gj and GHSA-225p-f8jh-f3rh fixes. */
export const STORAGE_LAYOUT_VERSION = 'v2';

/** What an owner index entry records about one stored value: its storage key, size, age, scope and deadline. */
export interface RememberIndexEntry {
  key: string;
  bytes: number;
  createdAt: number;
  scope: RememberScope;
  /** When the value expires, in epoch ms: a store may keep the entry longer (Cloudflare KV keeps 60 seconds or more). */
  expiresAt?: number;
}

/** Whether an index entry's value has passed its recorded deadline, whatever the store still keeps. */
export function isExpiredIndexEntry(entry: RememberIndexEntry, now = Date.now()): boolean {
  return typeof entry.expiresAt === 'number' && entry.expiresAt <= now;
}

/** A storage key part, encoded so the `:` separator cannot appear in it. */
export function encodeKeyPart(value: string): string {
  return encodeURIComponent(value);
}

/** The prefix of an owner's index entries: one per value the owner stored, beside the values themselves. */
export function ownerIndexPrefix(keyPrefix: string, owner: string): string {
  return `${keyPrefix}${STORAGE_LAYOUT_VERSION}:owner:${encodeKeyPart(owner)}:`;
}

/** The glob of every owner's index entries (`ownerIndexPrefix` with any owner). */
export function allOwnerIndexPattern(keyPrefix: string): string {
  return `${escapeGlob(`${keyPrefix}${STORAGE_LAYOUT_VERSION}:owner:`)}*`;
}

/** The glob of an owner's index entries, with the owner matched literally. */
export function ownerIndexPattern(keyPrefix: string, owner: string): string {
  return `${escapeGlob(ownerIndexPrefix(keyPrefix, owner))}*`;
}

/** The index entry key of `storageKey` for `owner`. */
export function ownerIndexKey(keyPrefix: string, owner: string, storageKey: string): string {
  return ownerIndexPrefix(keyPrefix, owner) + encodeKeyPart(storageKey);
}

/** Read an index entry; undefined when it is missing or not one. */
export async function readIndexEntry(
  store: RememberStoreInterface,
  indexKey: string,
): Promise<RememberIndexEntry | undefined> {
  const stored = await store.getValue<unknown>(indexKey);
  const parsed = typeof stored === 'string' ? safeParse(stored) : stored;
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const entry = parsed as Partial<RememberIndexEntry>;
  return typeof entry.key === 'string' && typeof entry.bytes === 'number' ? (entry as RememberIndexEntry) : undefined;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The index entries of `owner`, by index key. */
export async function ownerIndex(
  store: RememberStoreInterface,
  keyPrefix: string,
  owner: string,
): Promise<Map<string, RememberIndexEntry>> {
  const indexKeys = await store.keys(ownerIndexPattern(keyPrefix, owner));
  const entries = await Promise.all(indexKeys.map((indexKey) => readIndexEntry(store, indexKey)));
  const index = new Map<string, RememberIndexEntry>();
  indexKeys.forEach((indexKey, position) => {
    const entry = entries[position];
    if (entry) index.set(indexKey, entry);
  });
  return index;
}
