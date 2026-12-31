import { createGlobMatcher, escapeGlob } from '@frontmcp/utils';

import type { RememberScope } from '../remember.types';
import { escapedGlobHead, MAX_GLOB_LENGTH } from './remember-key-prefix';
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
  /** The write that set the entry, so a write it refuses takes back only its own entry. */
  writeId?: string;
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

/**
 * The keys under `prefix` (which starts with the store's `keyPrefix`), matched literally, whose remainder matches the
 * glob `pattern`; the stores that add `keyPrefix` themselves recognise it escaped. A prefix too long for one glob (a
 * session id can run to hundreds of characters) is listed by its first part and checked in full here.
 */
export async function keysUnder(
  store: RememberStoreInterface,
  keyPrefix: string,
  prefix: string,
  pattern = '*',
): Promise<string[]> {
  const literal = escapeGlob(prefix);
  if (literal.length + pattern.length <= MAX_GLOB_LENGTH) {
    return (await store.keys(literal + pattern)).filter((key) => key.startsWith(prefix));
  }
  const head = escapedGlobHead(prefix);
  const matchesRemainder = pattern === '*' ? () => true : createGlobMatcher(pattern);
  return (await store.keys(`${head}*`)).filter(
    (key) => key.startsWith(prefix) && matchesRemainder(key.slice(prefix.length)),
  );
}

/** The key that says the value under `earlierStorageKey` (of `earlierKeyPrefix`) no longer counts for this server. */
export function leftKey(keyPrefix: string, earlierStorageKey: string): string {
  return `${keyPrefix}${STORAGE_LAYOUT_VERSION}:left:${encodeKeyPart(earlierStorageKey)}`;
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
  return parseIndexEntry(await store.getValue<unknown>(indexKey));
}

/** An index entry from what the store returned for its key; undefined when it is not one. */
export function parseIndexEntry(stored: unknown): RememberIndexEntry | undefined {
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
  const indexKeys = await keysUnder(store, keyPrefix, ownerIndexPrefix(keyPrefix, owner));
  const entries = await Promise.all(indexKeys.map((indexKey) => readIndexEntry(store, indexKey)));
  const index = new Map<string, RememberIndexEntry>();
  indexKeys.forEach((indexKey, position) => {
    const entry = entries[position];
    if (entry) index.set(indexKey, entry);
  });
  return index;
}
