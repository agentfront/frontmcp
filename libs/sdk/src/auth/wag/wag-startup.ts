import {
  bindWagEntry,
  checkWagEntryBinding,
  claimWagKey,
  resolveTenant,
  WAG_PROFILE,
  WAG_TOKEN_RESERVED_CLAIMS,
  wagAccessTokenClaims,
  type AssertionGrantsOptions,
  type TenantResolver,
  type WagGrantEntry,
  type WagStore,
} from '@frontmcp/auth';
import { MemoryStorageAdapter, randomUUID, StorageNotSupportedError, type StorageAdapter } from '@frontmcp/utils';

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

/**
 * The `wag` entries of `auth.assertionGrants`.
 * @experimental
 */
export function wagEntriesOf(grants: AssertionGrantsOptions | undefined): WagGrantEntry[] {
  return (grants?.issuers ?? []).filter((entry): entry is WagGrantEntry => entry.profile === WAG_PROFILE);
}

/**
 * The claim a WAG token carries its tenant in: a string `auth.tenant`, else `assertionGrants.tenantClaim`.
 * @experimental
 */
export function wagTenantClaimFor(
  grants: AssertionGrantsOptions,
  tenant: TenantResolver | undefined,
): string | undefined {
  return typeof tenant === 'string' ? tenant : grants.tenantClaim;
}

/** Every tenant a WAG entry can give a token: its `tenant`, or each tenant `audTenants` maps to. */
function tenantsOf(entry: WagGrantEntry): string[] {
  if (entry.tenant !== undefined) return [entry.tenant];
  return [...new Set(Object.values(entry.audTenants ?? {}))];
}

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
  const tenanted = wagEntriesOf(grants).filter((entry) => tenantsOf(entry).length > 0);
  const first = tenanted[0];
  if (first === undefined) return;
  if (tenant === undefined) {
    throw new WagStartupError(
      `auth.assertionGrants entry '${first.id}' names a tenant, so auth.tenant must name the claim that carries it`,
    );
  }
  const claim = wagTenantClaimFor(grants, tenant);
  if (claim === undefined) {
    throw new WagStartupError(
      'auth.tenant is a function, so auth.assertionGrants.tenantClaim must name the claim WAG tokens carry the tenant in',
    );
  }
  if (WAG_TOKEN_RESERVED_CLAIMS.includes(claim) || Object.hasOwn(issuingServer, claim)) {
    throw new WagStartupError(`WAG tokens cannot carry their tenant in '${claim}', a claim they use for another value`);
  }
  for (const entry of tenanted) {
    for (const value of tenantsOf(entry)) {
      if (readBackTenant(entry, claim, value, tenant, issuingServer) !== value) {
        throw new WagStartupError(
          `auth.tenant does not read the tenant of auth.assertionGrants entry '${entry.id}' back from the claim ` +
            `'${claim}' of its tokens`,
        );
      }
    }
  }
}

/** The tenant `auth.tenant` reads from a sample WAG token of `entry` carrying `value` in `claim`. */
function readBackTenant(
  entry: WagGrantEntry,
  claim: string,
  value: string,
  tenant: TenantResolver,
  issuingServer: Readonly<Record<string, unknown>>,
): string | undefined {
  const sample = wagAccessTokenClaims({
    issuer: 'https://issuer.invalid',
    audience: 'https://resource.invalid',
    entry: { id: entry.id, issuer: entry.issuer },
    grantSubject: 'startup-check',
    scopes: [],
    tenant: { claim, value },
    issuingServer,
    issuedAt: 0,
    ttlSeconds: 1,
    jti: 'startup-check',
  });
  try {
    return resolveTenant(sample, tenant);
  } catch {
    return undefined;
  }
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
    const binding = {
      id: entry.id,
      issuer: entry.issuer,
      ...(entry.match !== undefined && { match: entry.match }),
      ...(entry.tenant !== undefined && { tenant: entry.tenant }),
      ...(entry.audTenants !== undefined && { audTenants: entry.audTenants }),
    };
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
