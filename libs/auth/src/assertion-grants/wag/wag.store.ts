import { randomUUID, sha256Base64url, StorageNotSupportedError, type StorageAdapter } from '@frontmcp/utils';

/**
 * The storage operations the WAG replay record, agent cap and entry binding use.
 * @experimental
 */
export type WagStore = Pick<
  StorageAdapter,
  'get' | 'set' | 'exists' | 'incr' | 'decr' | 'keys' | 'mget' | 'setIfAbsent' | 'setIfEquals' | 'deleteIfEquals'
>;

/**
 * Where an entry's admitted agents are recorded: `wag-agent:<entry id>:<sha256(sub)>`.
 * @experimental
 */
export const WAG_AGENT_KEY_PREFIX = 'wag-agent:';

/**
 * Where an entry's admitted agents are counted: `wag-agent-count:<entry id>`, holding `<generation>:<count>`; each
 * recount starts a new generation, so a recount write delayed past another recount never matches.
 * @experimental
 */
export const WAG_AGENT_COUNT_KEY_PREFIX = 'wag-agent-count:';

/**
 * Where an entry's last recount of its agents is recorded: `wag-agent-repair:<entry id>`.
 * @experimental
 */
export const WAG_AGENT_REPAIR_KEY_PREFIX = 'wag-agent-repair:';

/**
 * How long a new agent's reservation lives before it is finished, in seconds.
 * @experimental
 */
export const WAG_AGENT_RESERVATION_TTL_SECONDS = 60;

/**
 * How often an entry's agent count may be recounted from its agent records, in seconds.
 * @experimental
 */
export const WAG_AGENT_REPAIR_INTERVAL_SECONDS = 30;

/**
 * Where a static entry's id is bound to its issuer, match and tenant: `wag-entry:<entry id>`.
 * @experimental
 */
export const WAG_ENTRY_BINDING_KEY_PREFIX = 'wag-entry:';

/** How long a binding recorded without a conditional write settles before it is read back, in milliseconds. */
const BINDING_SETTLE_MS = 500;

/** The value of an agent record once the agent is admitted. */
const ADMITTED = 'admitted';
/** The value prefix of an agent record a request is still admitting. */
const RESERVING_PREFIX = 'reserving:';
/** How many times a recount retries when the count moves under it. */
const REPAIR_ATTEMPTS = 3;
/** How many times counting a new agent retries when other admissions change the count first. */
const COUNT_ATTEMPTS = 32;
/** `<generation>:<count>`, or a bare count written before generations. */
const AGENT_COUNT_PATTERN = /^(\d+)(?::(\d+))?$/;

/** An entry's agent count, and the generation of the recount that last wrote it. */
interface AgentCount {
  generation: number;
  count: number;
}

/**
 * Store `key` only where it is absent, and say whether this call stored it; a storage failure throws.
 * @throws StorageNotSupportedError when the storage has no conditional write
 * @experimental
 */
export async function claimWagKey(store: WagStore, key: string, ttlSeconds?: number): Promise<boolean> {
  return claimWagKeyWithValue(store, key, randomUUID(), ttlSeconds);
}

/**
 * The outcome of admitting an agent: admitted; refused at the entry's `maxAgents`; or pending, while another request
 * is admitting the same agent, which the caller answers as a retry.
 * @experimental
 */
export type WagAgentAdmission = 'admitted' | 'limit' | 'pending';

/**
 * Admit an agent of an entry under `maxAgents`: a known agent always, a new one while fewer than `maxAgents` are known.
 * A new agent is reserved with a TTL, counted, then recorded as admitted; a count left by a request that died between
 * those steps is taken back by a later recount. At most `maxAgents` distinct agents are admitted.
 * @throws StorageNotSupportedError when the store has no compare-and-set
 * @experimental
 */
export async function admitWagAgent(
  store: WagStore,
  entryId: string,
  sub: string,
  maxAgents: number,
): Promise<WagAgentAdmission> {
  const agentKey = `${WAG_AGENT_KEY_PREFIX}${entryId}:${sha256Base64url(sub)}`;
  const first = await reserveAndCount(store, entryId, agentKey, maxAgents);
  if (first !== 'over') return first;
  if (!(await repairWagAgentCount(store, entryId, maxAgents))) return 'limit';
  const second = await reserveAndCount(store, entryId, agentKey, maxAgents);
  return second === 'over' ? 'limit' : second;
}

/**
 * Admit an agent through a store without conditional writes (KV) that every instance shares, without a lock: a known
 * agent always, a new one while fewer than `maxAgents` agent records are listed. Agents admitted at the same moment on
 * other instances, or not listed yet by an eventually consistent store, can pass `maxAgents` by their number.
 * @experimental
 */
export async function admitWagAgentWithoutLock(
  store: WagStore,
  entryId: string,
  sub: string,
  maxAgents: number,
): Promise<'admitted' | 'limit'> {
  const agentKey = `${WAG_AGENT_KEY_PREFIX}${entryId}:${sha256Base64url(sub)}`;
  if ((await store.get(agentKey)) !== null) return 'admitted';
  const known = await store.keys(`${WAG_AGENT_KEY_PREFIX}${entryId}:*`);
  if (known.length >= maxAgents) return 'limit';
  await store.set(agentKey, ADMITTED);
  return 'admitted';
}

/**
 * Take back the increments of an entry's agent count that have no live agent record, at most once per
 * {@link WAG_AGENT_REPAIR_INTERVAL_SECONDS}; the count never drops below the agents admitted or being admitted.
 * @returns whether the count was lowered below `maxAgents`
 * @experimental
 */
export async function repairWagAgentCount(store: WagStore, entryId: string, maxAgents: number): Promise<boolean> {
  const repairKey = `${WAG_AGENT_REPAIR_KEY_PREFIX}${entryId}`;
  if (!(await claimWagKey(store, repairKey, WAG_AGENT_REPAIR_INTERVAL_SECONDS))) return false;
  const startedAt = Date.now();
  const countKey = `${WAG_AGENT_COUNT_KEY_PREFIX}${entryId}`;
  // The count is read before the records: an increment it holds has its record written already
  const observedRaw = await store.get(countKey);
  const observed = parseAgentCount(observedRaw);
  if (observed === undefined) return false;
  const recordKeys = await store.keys(`${WAG_AGENT_KEY_PREFIX}${entryId}:*`);
  const records = recordKeys.length === 0 ? [] : await store.mget(recordKeys);
  const leaked = observed.count - records.filter((value) => value !== null).length;
  if (leaked <= 0) return false;
  for (let attempt = 0; attempt < REPAIR_ATTEMPTS; attempt++) {
    // A recount that outlives its period could overlap the next one and take the same increments back twice
    if (Date.now() - startedAt > (WAG_AGENT_REPAIR_INTERVAL_SECONDS * 1000) / 2) return false;
    const currentRaw = attempt === 0 ? observedRaw : await store.get(countKey);
    const current = parseAgentCount(currentRaw);
    if (currentRaw === null || current === undefined) return false;
    // Another recount since the observation started a new generation: its count describes other agents
    if (current.generation !== observed.generation || current.count < observed.count) return false;
    const repaired = { generation: current.generation + 1, count: current.count - leaked };
    if (await compareAndSet(store, countKey, currentRaw, formatAgentCount(repaired))) return repaired.count < maxAgents;
  }
  return false;
}

/** Reserve a new agent and count it; 'over' when the count passed `maxAgents` and the reservation was let go. */
async function reserveAndCount(
  store: WagStore,
  entryId: string,
  agentKey: string,
  maxAgents: number,
): Promise<WagAgentAdmission | 'over'> {
  const recorded = await store.get(agentKey);
  if (recorded !== null) return isReservation(recorded) ? 'pending' : 'admitted';
  const reservation = `${RESERVING_PREFIX}${randomUUID()}`;
  if (!(await claimWagKeyWithValue(store, agentKey, reservation, WAG_AGENT_RESERVATION_TTL_SECONDS))) {
    const holder = await store.get(agentKey);
    return holder !== null && !isReservation(holder) ? 'admitted' : 'pending';
  }
  const countKey = `${WAG_AGENT_COUNT_KEY_PREFIX}${entryId}`;
  try {
    const count = await countNewAgent(store, countKey);
    if (count === undefined) {
      await releaseReservation(store, agentKey, reservation);
      return 'pending';
    }
    if (count > maxAgents) {
      await releaseReservation(store, agentKey, reservation);
      return 'over';
    }
    // False when the reservation expired first: its increment stays for a recount to take back
    return (await compareAndSet(store, agentKey, reservation, ADMITTED)) ? 'admitted' : 'pending';
  } catch (error) {
    // A failed write may have been applied: an increment left behind stays for a recount to take back
    await releaseReservation(store, agentKey, reservation);
    throw error;
  }
}

function isReservation(value: string): boolean {
  return value.startsWith(RESERVING_PREFIX);
}

/** Add one to an entry's agent count in its generation; undefined when other admissions kept changing it first. */
async function countNewAgent(store: WagStore, countKey: string): Promise<number | undefined> {
  for (let attempt = 0; attempt < COUNT_ATTEMPTS; attempt++) {
    const raw = await store.get(countKey);
    if (raw === null) {
      // Start at zero and count by compare-and-set, as a read-back cannot tell which caller created the count
      await claimWagKeyWithValue(store, countKey, formatAgentCount({ generation: 0, count: 0 }));
      continue;
    }
    const current = parseAgentCount(raw);
    if (current === undefined) throw new Error(`The WAG agent count ${countKey} is malformed`);
    const next = { generation: current.generation, count: current.count + 1 };
    if (await compareAndSet(store, countKey, raw, formatAgentCount(next))) return next.count;
  }
  return undefined;
}

function parseAgentCount(value: string | null): AgentCount | undefined {
  const match = value === null ? null : AGENT_COUNT_PATTERN.exec(value);
  if (!match) return undefined;
  if (match[2] === undefined) return { generation: 0, count: Number(match[1]) };
  return { generation: Number(match[1]), count: Number(match[2]) };
}

function formatAgentCount({ generation, count }: AgentCount): string {
  return `${generation}:${count}`;
}

async function compareAndSet(store: WagStore, key: string, expected: string, value: string): Promise<boolean> {
  if (!store.setIfEquals) throw new StorageNotSupportedError('setIfEquals', 'WAG store');
  return store.setIfEquals(key, expected, value);
}

/** Let go of a reservation where the write can fail: one left behind expires. */
async function releaseReservation(store: WagStore, agentKey: string, reservation: string): Promise<void> {
  try {
    if (store.deleteIfEquals) await store.deleteIfEquals(agentKey, reservation);
  } catch {
    // The reservation expires after WAG_AGENT_RESERVATION_TTL_SECONDS
  }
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
 * For a store without a conditional write: compare a static entry's binding with the recorded one, or record it where
 * there is none and read it back after `settleMs`, so an instance whose binding another one overwrote refuses it. Not
 * atomic: two instances that each read back their own binding before the other writes are not told apart.
 * @returns a description of the recorded binding when it differs
 * @experimental
 */
export async function checkWagEntryBinding(
  store: WagStore,
  binding: WagEntryBinding,
  settleMs = BINDING_SETTLE_MS,
): Promise<string | undefined> {
  const key = `${WAG_ENTRY_BINDING_KEY_PREFIX}${binding.id}`;
  const value = canonicalBinding(binding);
  let recorded = await store.get(key);
  if (recorded === null) {
    await store.set(key, value);
    await new Promise((resolve) => setTimeout(resolve, settleMs));
    recorded = await store.get(key);
    if (recorded === null) {
      throw new Error(`The binding of WAG entry '${binding.id}' was not found after it was recorded`);
    }
  }
  return recorded === value ? undefined : recorded;
}

async function claimWagKeyWithValue(
  store: WagStore,
  key: string,
  value: string,
  ttlSeconds?: number,
): Promise<boolean> {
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
