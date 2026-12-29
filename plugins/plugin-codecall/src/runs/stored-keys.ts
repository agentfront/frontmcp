import type { ResultOwner } from '@frontmcp/plugin-result-handles';
import {
  bytesToHex,
  canonicalJson,
  hmacSha256,
  MemoryStorageAdapter,
  randomBytes,
  secretFromEnv,
  sha256Hex,
  type NamespacedStorage,
} from '@frontmcp/utils';

const encoder = new TextEncoder();

/** The server secret run records and kept values are stored under, from the environment; undefined when none is set. */
export function storeSecretFromEnv(): string | undefined {
  return (
    secretFromEnv('MCP_CODECALL_SECRET') ?? secretFromEnv('MCP_SESSION_SECRET') ?? secretFromEnv('MCP_SERVER_SECRET')
  );
}

let processSecret: Uint8Array | undefined;

/** The key of `secret`, else of the environment's secret, else of a secret made once for this process. */
export function storeKeyOf(secret?: string): Uint8Array {
  const configured = secret || storeSecretFromEnv();
  if (configured) return encoder.encode(configured);
  processSecret ??= randomBytes(32);
  return processSecret;
}

/**
 * The handle a store keeps `name` under: an HMAC of it under the server's key, in a UUID's shape, so the keys a record
 * is stored and encrypted under cannot be made from what a client knows (a run id, a kept name, a session).
 */
export function sealedHandleOf(key: Uint8Array, purpose: 'run' | 'kept' | 'link' | 'answer', name: string): string {
  const hex = bytesToHex(hmacSha256(key, encoder.encode(`codecall-${purpose}:${name}`)));
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Who a per-owner limit counts: the caller across its sessions (`'scoped-caller'`, apart from older counts), else the session. */
export function countedOwnerOf(owner: ResultOwner): string {
  return sha256Hex(canonicalJson(owner.caller ? ['scoped-caller', owner.caller] : ['session', owner.session ?? null]));
}

/** Whether a memory store has room for a new entry under `maxEntries` (0: no limit); another kind of store always has. */
export function hasRoomFor(storage: NamespacedStorage, maxEntries: number): boolean {
  const { root } = storage;
  return maxEntries <= 0 || !(root instanceof MemoryStorageAdapter) || root.getStats().size < maxEntries;
}

/** Whether a store of `maxEntries` in memory takes an entry under `key`: one it has always, a new one while it has room. */
export async function admitsEntry(storage: NamespacedStorage, maxEntries: number, key: string): Promise<boolean> {
  return hasRoomFor(storage, maxEntries) || (await storage.exists(key));
}

/** A new entry that a memory store at `maxEntries` does not take: it drops none of those it has to make room. */
export function storeFullError(): RangeError {
  return new RangeError(
    'The memory store holds storage.memory.maxEntries entries; a new one is kept once others expire',
  );
}

/** What a per-owner limit counts, in the current window of `windowSeconds` and the one before it together. */
interface OwnerLimit {
  what: string;
  limit: number;
  windowSeconds: number;
}

/** The keys of the owner's counts in the current window and in the one before it. */
function countKeysOf(owner: ResultOwner, { what, windowSeconds }: OwnerLimit): [current: string, before: string] {
  const window = Math.floor(Date.now() / (windowSeconds * 1000));
  const keyOf = (at: number) => `${what}:${countedOwnerOf(owner)}:${at}`;
  return [keyOf(window), keyOf(window - 1)];
}

/** Adds one to the count `key` of a window, which stays until the next window is over; nothing when that fails. */
async function countIn(counters: NamespacedStorage, key: string, { windowSeconds }: OwnerLimit): Promise<number> {
  const count = await counters.incr(key);
  try {
    await counters.expire(key, 2 * windowSeconds);
    return count;
  } catch (error: unknown) {
    await counters.decr(key).catch(() => undefined);
    throw error;
  }
}

const countOf = (stored: string | null) => Math.max(Number(stored) || 0, 0);

/**
 * Counts one more of what `owner` keeps, under the key it returns. Past the limit, the count is taken back and a
 * RangeError names what it counts.
 */
export async function countForOwner(
  counters: NamespacedStorage,
  owner: ResultOwner,
  counted: OwnerLimit,
): Promise<string> {
  const { what, limit } = counted;
  const [current, before] = countKeysOf(owner, counted);
  const count = await countIn(counters, current, counted);
  try {
    if (count + countOf(await counters.get(before)) > limit) {
      throw new RangeError(`This caller reached its limit of ${limit} ${what}; earlier ones count until they expire`);
    }
    return current;
  } catch (error: unknown) {
    await counters.decr(current).catch(() => undefined);
    throw error;
  }
}

/**
 * Counts in the current window what {@link countForOwner} counted under `key` in an earlier one, under the key it
 * returns: for something kept longer than from when it was first counted. It is no new one, so no limit refuses it. The
 * count under `key` stays until the caller, once it stored the new key, takes it back with {@link uncountForOwner}.
 */
export async function recountForOwner(
  counters: NamespacedStorage,
  owner: ResultOwner,
  counted: OwnerLimit,
  key: string,
): Promise<string> {
  const [current] = countKeysOf(owner, counted);
  if (key !== current) await countIn(counters, current, counted);
  return current;
}

/** Takes back what {@link countForOwner} counted under `key`, while that counts. */
export async function uncountForOwner(
  counters: NamespacedStorage,
  owner: ResultOwner,
  counted: OwnerLimit,
  key: string,
): Promise<void> {
  if (countKeysOf(owner, counted).includes(key)) await counters.decr(key);
}
