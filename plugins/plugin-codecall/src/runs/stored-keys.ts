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
export function sealedHandleOf(key: Uint8Array, purpose: 'run' | 'kept', name: string): string {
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

/**
 * Counts one more of what `owner` keeps in the current window of `windowSeconds`; the current and the previous windows
 * count together. Past `limit`, the count is taken back and a RangeError names `what`.
 */
export async function countForOwner(
  counters: NamespacedStorage,
  owner: ResultOwner,
  { what, limit, windowSeconds }: { what: string; limit: number; windowSeconds: number },
): Promise<void> {
  const window = Math.floor(Date.now() / (windowSeconds * 1000));
  const keyOf = (at: number) => `${what}:${countedOwnerOf(owner)}:${at}`;
  const counted = await counters.incr(keyOf(window));
  try {
    await counters.expire(keyOf(window), 2 * windowSeconds);
    const before = Number(await counters.get(keyOf(window - 1))) || 0;
    if (counted + Math.max(before, 0) > limit) {
      throw new RangeError(`This caller reached its limit of ${limit} ${what}; earlier ones count until they expire`);
    }
  } catch (error: unknown) {
    await counters.decr(keyOf(window)).catch(() => undefined);
    throw error;
  }
}
