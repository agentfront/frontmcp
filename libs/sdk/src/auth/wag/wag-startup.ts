import {
  bindWagEntry,
  checkWagEntryBinding,
  claimWagKey,
  wagEntryBindingOf,
  wagTenantClaimFor,
  wagTenantClaimProblem,
  wagTenantReadsBack,
  wagTenantSetupProblem,
  type AssertionGrantsOptions,
  type TenantResolver,
  type WagGrantEntry,
  type WagRegistry,
  type WagStore,
} from '@frontmcp/auth';
import {
  MemoryStorageAdapter,
  randomUUID,
  StorageNotSupportedError,
  timingSafeEqual,
  type StorageAdapter,
} from '@frontmcp/utils';

import type { FrontMcpLogger } from '../../common';

/**
 * The info line a server with WAG support logs once at startup.
 * @experimental
 */
export const WAG_EXPERIMENTAL_NOTICE = 'WAG support is experimental (draft-carleton-workload-authz-grant-02)';

/**
 * A WAG configuration the server refuses to start with.
 * @experimental
 */
export class WagStartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WagStartupError';
  }
}

export { wagEntriesOf, wagTenantClaimFor } from '@frontmcp/auth';

/**
 * Refuse a tenant setup in which the server could not read back the tenant of the WAG tokens it issues.
 * @throws WagStartupError naming the setting to change
 * @experimental
 */
export function checkWagTenantSetup(
  grants: AssertionGrantsOptions,
  tenant: TenantResolver | undefined,
  issuingServer: Readonly<Record<string, unknown>>,
): void {
  const problem = wagTenantSetupProblem(grants, tenant, issuingServer);
  if (problem !== undefined) throw new WagStartupError(problem);
}

/**
 * Log, once per server, that WAG support is experimental, and when `auth.dpop.required` keeps senders without DPoP out.
 * @experimental
 */
export function announceWagSupport(logger: FrontMcpLogger, dpopRequired: boolean): void {
  logger.info(WAG_EXPERIMENTAL_NOTICE);
  if (dpopRequired) {
    logger.info(
      'auth.dpop.required is on: a platform that sends workload authorization grants without DPoP cannot use this server',
    );
  }
}

/**
 * Where the replay store comes from, and the deployment it runs in.
 * @experimental
 */
export interface WagReplayStoreSetup {
  /** The persistent token storage, when one is configured. */
  persistent: StorageAdapter | undefined;
  allowPerInstanceReplay: boolean;
  /** `getRuntimeContext().deployment`. */
  deployment: string;
  logger: FrontMcpLogger;
  /** A dedicated in-memory store, closed with the server. */
  createMemory: () => Promise<StorageAdapter>;
  /** The id of an entry that sets `maxAgents`, whose agents are counted with compare-and-set writes. */
  agentCapEntry?: string;
}

/**
 * Probe the replay store with one conditional write and choose the store used jti records are kept in.
 * @throws WagStartupError when the store holds a record only per instance and `allowPerInstanceReplay` is off
 * @experimental
 */
export async function prepareWagReplayStore(setup: WagReplayStoreSetup): Promise<WagStore> {
  const { persistent, allowPerInstanceReplay, deployment, logger } = setup;
  const candidate = persistent ?? (await setup.createMemory());
  if (!(await hasConditionalWrite(candidate))) {
    if (!allowPerInstanceReplay) {
      throw new WagStartupError(
        'The token storage has no conditional write, so a used WAG jti cannot be recorded once for every instance; ' +
          'use Redis or SQLite token storage, or set auth.assertionGrants.allowPerInstanceReplay: true',
      );
    }
    logger.warn(
      'auth.assertionGrants.allowPerInstanceReplay: the token storage has no conditional write, so each instance ' +
        'records used WAG jti values in its own memory',
    );
    return setup.createMemory();
  }
  if (setup.agentCapEntry !== undefined) await checkCompareAndSet(candidate, setup.agentCapEntry);
  const inMemory = persistent === undefined || persistent instanceof MemoryStorageAdapter;
  if (!inMemory) return candidate;
  const multiInstance = deployment === 'distributed' || deployment === 'serverless';
  if (multiInstance && !allowPerInstanceReplay) {
    throw new WagStartupError(
      `Used WAG jti values would be recorded in memory in a ${deployment} deployment, once per instance; use Redis ` +
        'or SQLite token storage, or set auth.assertionGrants.allowPerInstanceReplay: true',
    );
  }
  logger.warn(
    multiInstance
      ? `auth.assertionGrants.allowPerInstanceReplay: used WAG jti values are recorded in memory in a ${deployment} deployment, once per instance`
      : `Used WAG jti values are recorded in memory (deployment: ${deployment}); configure Redis or SQLite token storage before running more than one instance`,
  );
  return candidate;
}

/** Whether one conditional write succeeds; false when the store has none, a throw for any other failure. */
async function hasConditionalWrite(store: StorageAdapter): Promise<boolean> {
  try {
    await claimWagKey(store, `wag-probe:${randomUUID()}`, 1);
    return true;
  } catch (error) {
    if (error instanceof StorageNotSupportedError) return false;
    throw new WagStartupError(
      `The WAG replay store could not be probed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Refuse a store without compare-and-set when an entry counts its agents. */
async function checkCompareAndSet(store: WagStore, entryId: string): Promise<void> {
  const key = `wag-probe:${randomUUID()}`;
  let swapped: boolean;
  try {
    await store.set(key, 'reserved', { ttlSeconds: 5 });
    if (!store.setIfEquals || !store.deleteIfEquals) throw new StorageNotSupportedError('setIfEquals', 'WAG store');
    swapped = await store.setIfEquals(key, 'reserved', 'admitted', { ttlSeconds: 5 });
    await store.deleteIfEquals(key, 'admitted');
  } catch (error) {
    if (!(error instanceof StorageNotSupportedError)) {
      throw new WagStartupError(
        `The WAG replay store could not be probed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    swapped = false;
  }
  if (!swapped) {
    throw new WagStartupError(
      `auth.assertionGrants entry '${entryId}' sets maxAgents, and the token storage has no compare-and-set to count ` +
        'its agents; use Redis or SQLite token storage, or remove maxAgents',
    );
  }
}

/**
 * Where static WAG entry ids are bound, and whether a store without a conditional write may bind them.
 * @experimental
 */
export interface WagBindingSetup {
  store: WagStore;
  /** `auth.assertionGrants.allowPerInstanceReplay`: also lets a store without a conditional write bind, not atomically. */
  allowPerInstanceReplay: boolean;
  logger: FrontMcpLogger;
}

/**
 * Record each static WAG entry's id with its issuer, match and tenant, and refuse an id recorded with other values.
 * @throws WagStartupError naming the entry, or when the store has no conditional write and nothing allows that
 * @experimental
 */
export async function bindStaticWagEntries(setup: WagBindingSetup, entries: readonly WagGrantEntry[]): Promise<void> {
  let warned = false;
  for (const entry of entries) {
    const binding = wagEntryBindingOf(entry);
    let conflict: string | undefined;
    try {
      conflict = await bindWagEntry(setup.store, binding);
    } catch (error) {
      if (!(error instanceof StorageNotSupportedError)) throw error;
      if (!setup.allowPerInstanceReplay) {
        throw new WagStartupError(
          'The token storage has no conditional write, so WAG entry ids cannot be bound once for every instance; use ' +
            'Redis or SQLite token storage, or set auth.assertionGrants.allowPerInstanceReplay: true',
        );
      }
      if (!warned) {
        warned = true;
        setup.logger.warn(
          'auth.assertionGrants.allowPerInstanceReplay: the token storage has no conditional write, so WAG entry ids ' +
            'are checked against their recorded settings but not bound atomically; two instances that start at once ' +
            'with other settings for one id are not told apart',
        );
      }
      conflict = await checkWagEntryBinding(setup.store, binding);
    }
    if (conflict !== undefined) {
      throw new WagStartupError(
        `auth.assertionGrants entry id '${entry.id}' is already bound to another issuer, match or tenant in the ` +
          'token storage; an entry id is never reused, so give this entry a new id',
      );
    }
  }
}

/**
 * Where the WAG registry keeps its records, and the deployment it runs in.
 * @experimental
 */
export interface WagRegistryStoreSetup {
  /** The persistent token storage, when one is configured. */
  persistent: StorageAdapter | undefined;
  /** `getRuntimeContext().deployment`. */
  deployment: string;
  logger: FrontMcpLogger;
  /** The store used when no persistent token storage is configured. */
  memory: () => Promise<StorageAdapter>;
}

/**
 * Probe the registry store's compare-and-set and choose it; a store without one (Cloudflare KV) fails startup.
 * @throws WagStartupError naming the storage to use
 * @experimental
 */
export async function prepareWagRegistryStore(setup: WagRegistryStoreSetup): Promise<StorageAdapter> {
  const { persistent, deployment, logger } = setup;
  const store = persistent ?? (await setup.memory());
  if (!(await hasCompareAndSet(store))) {
    throw new WagStartupError(
      'auth.assertionGrants.registry needs a token storage with compare-and-set and conditional delete (Redis, ' +
        'Upstash, SQLite, Cloudflare D1 or Durable Objects); this one has neither (Cloudflare KV, for one)',
    );
  }
  if (persistent !== undefined && !(persistent instanceof MemoryStorageAdapter)) return store;
  if (deployment === 'distributed' || deployment === 'serverless') {
    throw new WagStartupError(
      `auth.assertionGrants.registry would keep its entries in memory in a ${deployment} deployment, once per ` +
        'instance; use Redis, Upstash, SQLite, D1 or Durable Objects token storage',
    );
  }
  logger.warn(
    'auth.assertionGrants.registry keeps its entries in memory: they are lost on restart; configure Redis or SQLite ' +
      'token storage to keep them',
  );
  return store;
}

/** Whether one insert, one compare-and-set and one conditional delete succeed; false when the store lacks one. */
async function hasCompareAndSet(store: StorageAdapter): Promise<boolean> {
  const key = `wag-registry-probe:${randomUUID()}`;
  try {
    if (!store.setIfAbsent || !store.setIfEquals || !store.deleteIfEquals) return false;
    if (!(await store.setIfAbsent(key, 'a', { ttlSeconds: 5 }))) return false;
    if (!(await store.setIfEquals(key, 'a', 'b', { ttlSeconds: 1 }))) return false;
    return await store.deleteIfEquals(key, 'b');
  } catch (error) {
    if (error instanceof StorageNotSupportedError) return false;
    throw new WagStartupError(
      `The WAG registry store could not be probed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Refuse a registry that would need `JWT_SECRET` to seal its records but runs on the random per-process secret.
 * @throws WagStartupError naming JWT_SECRET
 * @experimental
 */
export function checkWagRegistrySecret(secretConfigured: boolean): void {
  if (secretConfigured) return;
  throw new WagStartupError(
    'auth.assertionGrants.registry seals its records with a key derived from JWT_SECRET; set JWT_SECRET (the random ' +
      'per-process secret differs on every instance and restart)',
  );
}

/** The `JWT_SECRET` minimum in bytes (RFC 7518 §3.2), which each of `registry.previousSecrets` is held to. */
const MIN_REGISTRY_SECRET_BYTES = 32;

/**
 * `registry.previousSecrets`, encoded, without repeats and without the current secret. Each is held to the `JWT_SECRET`
 * length rule: shorter than 32 bytes is refused in production and warned about elsewhere. One warning line says
 * previous secrets are in use; no value is ever logged.
 * @throws WagStartupError for an empty previous secret, or a short one in production
 * @experimental
 */
export function wagRegistryPreviousSecrets(
  previousSecrets: readonly string[] | undefined,
  currentSecret: Uint8Array,
  logger: FrontMcpLogger,
  production: boolean,
): Uint8Array[] {
  const encoder = new TextEncoder();
  const distinct: Uint8Array[] = [];
  for (const [index, secret] of (previousSecrets ?? []).entries()) {
    const name = `auth.assertionGrants.registry.previousSecrets[${index}]`;
    if (secret.trim() === '') throw new WagStartupError(`${name} is empty`);
    const bytes = encoder.encode(secret);
    if (bytes.length < MIN_REGISTRY_SECRET_BYTES) {
      const problem = `${name} is ${bytes.length} bytes; a JWT_SECRET needs at least ${MIN_REGISTRY_SECRET_BYTES}`;
      if (production) throw new WagStartupError(problem);
      logger.warn(`${problem}, which is refused in production`);
    }
    const repeated = [currentSecret, ...distinct].some((known) => sameBytes(known, bytes));
    if (!repeated) distinct.push(bytes);
  }
  if (distinct.length > 0) {
    logger.warn(
      `auth.assertionGrants.registry.previousSecrets holds ${distinct.length} previous secret(s): registry records ` +
        'sealed with one are read and sealed again with JWT_SECRET; remove them once startup logs that every record ' +
        'is sealed with JWT_SECRET',
    );
  }
  return distinct;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Refuse a registry whose tenant claim WAG tokens cannot carry; each stored tenant is read back before its write.
 * @throws WagStartupError naming the setting to change
 * @experimental
 */
export function checkWagRegistryTenantSetup(
  grants: AssertionGrantsOptions,
  tenant: TenantResolver | undefined,
  issuingServer: Readonly<Record<string, unknown>>,
): void {
  if (!grants.registry || tenant === undefined) return;
  const problem = wagTenantClaimProblem(grants, tenant, issuingServer);
  if (problem !== undefined) throw new WagStartupError(problem);
}

/** @experimental The check each registry write runs: `auth.tenant` reads the stored tenant back from a token. */
export function wagRegistryTenantReadsBack(
  grants: AssertionGrantsOptions,
  tenant: TenantResolver | undefined,
  issuingServer: Readonly<Record<string, unknown>>,
): ((value: string) => boolean) | undefined {
  const claim = tenant === undefined ? undefined : wagTenantClaimFor(grants, tenant);
  if (tenant === undefined || claim === undefined) return undefined;
  const writtenEntry = { id: 'registry-write', issuer: 'https://wip.invalid' };
  return (value) => wagTenantReadsBack(writtenEntry, claim, value, tenant, issuingServer);
}

/** @experimental Refuse static WAG entries whose id a stored registry entry holds or held; ids are never reused. */
export async function checkStaticIdsNotStored(registry: WagRegistry, entries: readonly WagGrantEntry[]): Promise<void> {
  const taken = await registry.storedIdsAmong(entries.map((entry) => entry.id));
  if (taken.length === 0) return;
  throw new WagStartupError(
    `auth.assertionGrants entry id '${taken.join("', '")}' is the id of a WAG registry entry; an entry id is never ` +
      'reused, so give the static entry a new id',
  );
}

/** @experimental Seal registry values found under `registry.previousSecrets` again, and log whether any remain. */
export async function resealWagRegistry(registry: WagRegistry, logger: FrontMcpLogger): Promise<void> {
  const notResealed = await registry.resealWithCurrentSecret();
  if (notResealed === 0) {
    logger.warn(
      'Every WAG registry record is sealed with JWT_SECRET: registry.previousSecrets is no longer needed, remove it',
    );
    return;
  }
  logger.warn(
    `${notResealed} WAG registry value(s) are not sealed with JWT_SECRET yet: keep registry.previousSecrets, and ` +
      'restart an instance once no instance runs an old secret',
  );
}
