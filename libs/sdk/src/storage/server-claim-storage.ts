import { isOrchestratedMode, isRedisTokenStorage } from '@frontmcp/auth';
import {
  createNamespacedStorage,
  createStorage,
  getRuntimeContext,
  MemoryStorageAdapter,
  type StorageConfig,
} from '@frontmcp/utils';

import { type ScopeEntry } from '../common';
import { sharedStorageOf } from '../common/metadata/shared-store.metadata';
import { isLongLivedProcess } from '../duty/lease-store';
import { ScopeConfigurationError } from '../errors';
import { isManifestMode } from '../front-mcp/manifest-mode.flag';
import type { Scope } from '../scope/scope.instance';
import { idempotencyStorageConfig } from '../tool/idempotency/idempotency-store';
import { isCloudflareStorage } from './cloudflare-storage';
import { SharedClaims, type OpenClaimStorage } from './shared-claims';
import { missingWorkerBinding } from './worker-binding';

const DEFAULT_JOBS_KEY_PREFIX = 'mcp:jobs:';
const DEFAULT_EVENTS_KEY_PREFIX = 'mcp:events:';

/** What a claim is for, which ends the prefix of its key. */
export type ClaimPurpose = 'webhook' | 'dpop' | 'upload';

/** The key prefix of the jobs, under which claims are kept in a store that has no prefix of its own for them. */
function jobsKeyPrefixOf({ metadata: { redis, jobs } }: ScopeEntry): string {
  const store = jobs?.store || undefined;
  const serverPrefix = store?.redis ? undefined : redis?.keyPrefix;
  return store?.keyPrefix ?? (serverPrefix === undefined ? DEFAULT_JOBS_KEY_PREFIX : `${serverPrefix}jobs:`);
}

function openWith(scope: ScopeEntry, config: StorageConfig, prefix: string): OpenClaimStorage {
  return async (signal) => {
    const storage = await createStorage({ ...config, prefix, fallback: 'error' });
    if (signal.aborted) await storage.disconnect();
    else scope.onDispose(() => storage.disconnect());
    return storage;
  };
}

/** Opens a store in this process's memory, which no other instance sees. */
function memoryClaimStorageOf(scope: ScopeEntry, purpose: ClaimPurpose): OpenClaimStorage {
  return openWith(scope, { type: 'memory' }, `mcp:${purpose}:`);
}

/** Opens the server's `auth.tokenStorage` for claims, which other instances share unless it is in memory. */
export function tokenClaimStorageOf(scope: ScopeEntry, purpose: ClaimPurpose): OpenClaimStorage | undefined {
  const tokenStorage = scope.auth?.tokenStorageAdapter;
  if (!tokenStorage || tokenStorage instanceof MemoryStorageAdapter) return undefined;
  return async () => createNamespacedStorage(tokenStorage, `${jobsKeyPrefixOf(scope)}${purpose}:`);
}

/** The D1 database or Durable Object of the first option that names one, with the prefix of the option's keys. */
function workerClaimStorageOf(scope: ScopeEntry): { config: StorageConfig; keyPrefix: string } | undefined {
  const { info, jobs, events, idempotency } = scope.metadata;
  const jobsStore = jobs?.store || undefined;
  const results = idempotency?.store || undefined;
  const candidates = [
    { option: 'jobs.store', store: jobsStore, keyPrefix: DEFAULT_JOBS_KEY_PREFIX },
    { option: 'events.store', store: events?.store, keyPrefix: DEFAULT_EVENTS_KEY_PREFIX },
    {
      option: 'idempotency.store',
      store: results,
      keyPrefix: idempotencyStorageConfig({ serverName: info.name, idempotency }).prefix,
    },
  ];
  for (const { option, store, keyPrefix = '' } of candidates) {
    const config = store && isCloudflareStorage(store.type) ? sharedStorageOf(store) : undefined;
    if (!store || !config) continue;
    const problem = missingWorkerBinding(option, config);
    if (problem) throw new ScopeConfigurationError(problem);
    return { config, keyPrefix: store.keyPrefix ?? keyPrefix };
  }
  return undefined;
}

/**
 * Opens the server's first store of these for claims: the Redis of `jobs.store`, the top-level `redis` (Upstash
 * included), the Redis of `events.store`, a Redis `auth.tokenStorage`, the SQLite of `jobs.store`, the top-level
 * `sqlite`, the SQLite of `events.store`, the D1 database or Durable Object of `jobs.store`, `events.store` and
 * `idempotency.store`, any other `auth.tokenStorage`, the Redis or SQLite of `idempotency.store`; undefined without
 * one. A Redis comes before a SQLite file, which only the processes of one machine share. The keys are under the key
 * prefix of the option that names the store, and under the jobs' in a store of no option's own.
 */
export function claimStorageOf(scope: ScopeEntry, purpose: ClaimPurpose): OpenClaimStorage | undefined {
  const { info, redis, jobs, events, idempotency } = scope.metadata;
  const jobsStore = jobs?.store || undefined;
  const eventsStore = events?.store;
  const serverRedis = jobsStore?.redis ?? redis;
  const serverSqlite = jobsStore?.sqlite ?? (scope as Scope).topLevelSqlite;
  const config = idempotencyStorageConfig({
    redis: serverRedis ?? eventsStore?.redis,
    sqlite: serverSqlite ?? eventsStore?.sqlite,
  });
  const inTokenStorage = tokenClaimStorageOf(scope, purpose);
  const tokensInRedis =
    inTokenStorage && isOrchestratedMode(scope.auth.options) && isRedisTokenStorage(scope.auth.options.tokenStorage);
  if (config.type !== 'memory' && !(config.type === 'sqlite' && tokensInRedis)) {
    const inEventsStore = config.type === 'sqlite' ? !serverSqlite : !serverRedis;
    if (config.type === 'sqlite' && serverSqlite && !jobsStore?.sqlite) (scope as Scope).topLevelSqliteUsed = true;
    const keyPrefix = inEventsStore ? (eventsStore?.keyPrefix ?? DEFAULT_EVENTS_KEY_PREFIX) : jobsKeyPrefixOf(scope);
    return openWith(scope, config, `${keyPrefix}${purpose}:`);
  }
  const workerStorage = tokensInRedis ? undefined : workerClaimStorageOf(scope);
  if (workerStorage) return openWith(scope, workerStorage.config, `${workerStorage.keyPrefix}${purpose}:`);
  if (inTokenStorage) return inTokenStorage;
  const results = idempotencyStorageConfig({ serverName: info.name, idempotency });
  return results.type === 'memory' ? undefined : openWith(scope, results, `${results.prefix}${purpose}:`);
}

/** Why a server without any of the stores of {@link claimStorageOf} shares no claims. */
export const NO_SHARED_STORE = 'the server has no store its instances share';

/** What a server says when its instances remember on their own `what` takes effect once, and the way out. */
export function claimsNotShared(what: string, reason: string): string {
  return (
    `${what}: ${reason}, so each instance remembers the ones it took in its own memory, and one sent to two ` +
    'instances can take effect twice. Give the server a store its instances share: a redis (Upstash works too), a ' +
    "sqlite for the processes of one machine, or on Cloudflare Workers idempotency: { store: { type: 'cloudflare-d1' } " +
    '}, which needs no idempotent tool.'
  );
}

/** Whether the deployment runs more than this process: a `distributed` one, or one whose instances come and go. */
export function isOneOfSeveralInstances(): boolean {
  return getRuntimeContext().deployment === 'distributed' || !isLongLivedProcess();
}

/**
 * Settles for `what` being remembered by each instance on its own, for `reason`: the log says so. A `distributed`
 * server is told that it runs as several instances, so it has to accept that with `idempotency.allowPerInstanceReplay`.
 * @throws ScopeConfigurationError in a `distributed` deployment without the option, unless a build only reads the server
 */
export function rememberPerInstance(scope: ScopeEntry, what: string, reason: string): void {
  const message = claimsNotShared(what, reason);
  const isAccepted = scope.metadata.idempotency?.allowPerInstanceReplay === true || isManifestMode(scope.metadata);
  if (getRuntimeContext().deployment === 'distributed' && !isAccepted) {
    throw new ScopeConfigurationError(
      `${message} To accept one use per instance, set idempotency: { allowPerInstanceReplay: true }.`,
    );
  }
  scope.logger.warn(message);
}

/**
 * The claims of a scope in `firstStore`, else in the server's own store, and in this process's memory when neither can
 * claim, where {@link rememberPerInstance} allows it. A server of several instances without a store hears it at its
 * start.
 */
export function serverClaimsOf(
  scope: ScopeEntry,
  purpose: ClaimPurpose,
  what: string,
  firstStore?: OpenClaimStorage,
): SharedClaims {
  const inMemory = memoryClaimStorageOf(scope, purpose);
  const store = firstStore ?? claimStorageOf(scope, purpose);
  if (!store && isOneOfSeveralInstances()) rememberPerInstance(scope, what, NO_SHARED_STORE);
  let isFirstStore = firstStore !== undefined;
  return new SharedClaims(store ?? inMemory, (error) => {
    const serverStore = isFirstStore ? claimStorageOf(scope, purpose) : undefined;
    isFirstStore = false;
    if (!serverStore) rememberPerInstance(scope, what, `the store can't claim one (${error.message})`);
    return serverStore ?? inMemory;
  });
}
