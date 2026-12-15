import { randomUUID, sha256Base64url, StorageNotSupportedError, type StorageAdapter } from '@frontmcp/utils';

/**
 * The storage operations the WAG replay record, agent cap and entry binding use.
 * @experimental
 */
export type WagStore = Pick<StorageAdapter, 'get' | 'set' | 'exists' | 'incr' | 'decr' | 'setIfAbsent'>;

/**
 * Where an entry's admitted agents are recorded: `wag-agent:<entry id>:<sha256(sub)>`.
 * @experimental
 */
export const WAG_AGENT_KEY_PREFIX = 'wag-agent:';

/**
 * Where an entry's admitted agents are counted: `wag-agent-count:<entry id>`.
 * @experimental
 */
export const WAG_AGENT_COUNT_KEY_PREFIX = 'wag-agent-count:';

/**
 * Where a static entry's id is bound to its issuer, match and tenant: `wag-entry:<entry id>`.
 * @experimental
 */
export const WAG_ENTRY_BINDING_KEY_PREFIX = 'wag-entry:';

/**
 * Store `key` only where it is absent, and say whether this call stored it; a storage failure throws.
 * @throws StorageNotSupportedError when the storage has no conditional write
 * @experimental
 */
export async function claimWagKey(store: WagStore, key: string, ttlSeconds?: number): Promise<boolean> {
  const value = randomUUID();
  const options = ttlSeconds === undefined ? undefined : { ttlSeconds };
  if (store.setIfAbsent) {
    try {
      return await store.setIfAbsent(key, value, options);
    } catch (error) {
      if (!(error instanceof StorageNotSupportedError)) throw error;
    }
  }
  await store.set(key, value, { ifNotExists: true, ...options });
  return (await store.get(key)) === value;
}

/**
 * Admit an agent of an entry under `maxAgents`: a known agent always, a new one while fewer than `maxAgents` are known.
 * At most `maxAgents` distinct agents are admitted, however many requests run at once.
 * @experimental
 */
export async function admitWagAgent(
  store: WagStore,
  entryId: string,
  sub: string,
  maxAgents: number,
): Promise<boolean> {
  const agentKey = `${WAG_AGENT_KEY_PREFIX}${entryId}:${sha256Base64url(sub)}`;
  const countKey = `${WAG_AGENT_COUNT_KEY_PREFIX}${entryId}`;
  if (await store.exists(agentKey)) return true;
  const count = await store.incr(countKey);
  if (count > maxAgents) {
    await store.decr(countKey);
    return store.exists(agentKey);
  }
  // A request for the same new agent may have recorded it first; then this request's count is returned
  if (!(await claimWagKey(store, agentKey))) await store.decr(countKey);
  return true;
}

/**
 * The values a static entry id is bound to.
 * @experimental
 */
export interface WagEntryBinding {
  id: string;
  issuer: string;
  match?: { claim: string; value: string };
  tenant?: string;
  audTenants?: Readonly<Record<string, string>>;
}

/**
 * Record a static entry's binding with one conditional write, or compare it with the one recorded; undefined when they
 * agree.
 * @returns a description of the recorded binding when it differs
 * @throws StorageNotSupportedError when the store has no conditional write (see {@link checkWagEntryBinding})
 * @throws Error when the binding cannot be read back after it was recorded
 * @experimental
 */
export async function bindWagEntry(store: WagStore, binding: WagEntryBinding): Promise<string | undefined> {
  const key = `${WAG_ENTRY_BINDING_KEY_PREFIX}${binding.id}`;
  const value = canonicalBinding(binding);
  await claimWagKeyWithValue(store, key, value);
  const recorded = await store.get(key);
  if (recorded === null)
    throw new Error(`The binding of WAG entry '${binding.id}' was not found after it was recorded`);
  return recorded === value ? undefined : recorded;
}

/**
 * For a store without a conditional write: compare a static entry's binding with the recorded one, and record it where
 * there is none. Not atomic: two instances that start at once with other settings for one id are not told apart.
 * @returns a description of the recorded binding when it differs
 * @experimental
 */
export async function checkWagEntryBinding(store: WagStore, binding: WagEntryBinding): Promise<string | undefined> {
  const key = `${WAG_ENTRY_BINDING_KEY_PREFIX}${binding.id}`;
  const value = canonicalBinding(binding);
  const recorded = await store.get(key);
  if (recorded === null) {
    await store.set(key, value);
    return undefined;
  }
  return recorded === value ? undefined : recorded;
}

async function claimWagKeyWithValue(store: WagStore, key: string, value: string): Promise<void> {
  if (store.setIfAbsent) {
    try {
      await store.setIfAbsent(key, value);
      return;
    } catch (error) {
      if (!(error instanceof StorageNotSupportedError)) throw error;
    }
  }
  await store.set(key, value, { ifNotExists: true });
}

function canonicalBinding(binding: WagEntryBinding): string {
  const audTenants = binding.audTenants ? Object.entries(binding.audTenants).sort(byKey) : null;
  return JSON.stringify([
    binding.issuer,
    binding.match ? [binding.match.claim, binding.match.value] : null,
    binding.tenant ?? null,
    audTenants,
  ]);
}

function byKey([left]: [string, string], [right]: [string, string]): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}
