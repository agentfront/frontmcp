import { StorageOperationError } from '../errors';

/** The members of a set a backend without sets keeps as a string (memory, SQLite): a JSON array of strings. */
export function parseStoredSet(key: string, raw: string | null): string[] {
  if (raw === null) return [];
  let members: unknown;
  try {
    members = JSON.parse(raw);
  } catch {
    members = undefined;
  }
  if (!Array.isArray(members) || !members.every((member) => typeof member === 'string')) {
    throw new StorageOperationError('setMembers', key, 'The key holds a value that is not a set');
  }
  return members;
}

/** A set as {@link parseStoredSet} reads it. */
export function serializeStoredSet(members: Iterable<string>): string {
  return JSON.stringify([...new Set(members)]);
}

/**
 * The TTL, in ms, of a set after members living `ttlSeconds` were added; undefined for no expiry.
 *
 * @param remainingMs - The set's TTL before: null when it is missing, -1 when it has no expiry
 */
export function storedSetTtlMs(remainingMs: number | null, ttlSeconds: number | undefined): number | undefined {
  if (ttlSeconds === undefined || remainingMs === -1) return undefined;
  return Math.max(remainingMs ?? 0, ttlSeconds * 1000);
}
