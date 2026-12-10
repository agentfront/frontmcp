import {
  createStorage,
  getEnv,
  getRuntimeContext,
  mkdir,
  realpath,
  sha256Hex,
  stat,
  writeFile,
  type RootStorage,
  type StorageConfig,
} from '@frontmcp/utils';

import {
  isRedisConnectionOptions,
  redisOptionsSchema,
  redisStorageConfigOf,
  type FrontMcpConfigType,
  type HealthProbeDefinition,
  type ScopeEntry,
} from '../common';
import { findProjectRoot } from '../common/types/options/sqlite/resolve';
import { UnsafeDutyStoreError } from '../errors/duty.errors';
import { isManifestMode } from '../front-mcp/manifest-mode.flag';
import type ProviderRegistry from '../provider/provider.registry';
import { ServerReadinessProbes } from '../provider/server-readiness-probes';
import { findReplaceableDirectory } from '../server/security/replaceable-directory';

/** What a lease is for (a duty, a worker, a workflow's schedule): each kind keeps its leases under a prefix of its own. */
export type LeaseKind = 'duty' | 'worker' | 'schedule';

/** Among which processes one holds a lease: those of a machine, of a project root, or of every machine on one Redis. */
export type LeaseScope = 'machine' | 'workspace' | 'cluster';

const OWNER_ONLY_DIRECTORY = 0o700;
const OWNER_ONLY_FILE = 0o600;
const GROUP_OR_OTHER_WRITE = 0o022;

/** Node's `os` and `path`, loaded on first use: leases are Node-only and a browser bundle must not import them. */
function nodeOs(): typeof import('os') {
  return require('os');
}

/** Node's `path`, loaded on first use. */
function nodePath(): typeof import('path') {
  return require('path');
}

/** Duties and workers need a long-lived process: not a serverless function, the edge or a browser. */
export function isLongLivedProcess(): boolean {
  const { runtime, deployment } = getRuntimeContext();
  return deployment !== 'serverless' && runtime !== 'edge' && runtime !== 'browser';
}

/**
 * A server starts its duties and workers, unless a build boots it only to read it; a container starts them only when
 * asked to, which it states in its config.
 */
export function startsBackgroundWork(config: FrontMcpConfigType): boolean {
  return !isManifestMode(config) && (config as { runBackground?: boolean }).runBackground !== false;
}

/**
 * Add `probe` to the `/readyz` of the scope `providers` serve, or, for the server's shared providers, to every scope's
 * (`ServerReadinessProbes`). A container has neither, so it adds nothing there.
 */
export function registerReadinessProbe(providers: ProviderRegistry, probe: HealthProbeDefinition): () => void {
  let scope: ScopeEntry;
  try {
    scope = providers.getActiveScope();
  } catch {
    return serverReadinessProbesOf(providers)?.register(probe) ?? (() => undefined);
  }
  return scope.registerHealthProbe(probe);
}

function serverReadinessProbesOf(providers: ProviderRegistry): ServerReadinessProbes | undefined {
  try {
    return providers.get(ServerReadinessProbes);
  } catch {
    return undefined;
  }
}

/**
 * Where the leases live: the server's Redis when it has one, otherwise a SQLite file every process on the machine
 * opens. In Redis a lease is per hostname, except a `'cluster'` one, which every machine shares.
 */
export function leaseStorageConfig(redis: unknown, kind: LeaseKind, scope: LeaseScope): StorageConfig {
  const parsed = redis === undefined ? undefined : redisOptionsSchema.safeParse(redis);
  if (parsed?.success && isRedisConnectionOptions(parsed.data)) {
    return {
      ...redisStorageConfigOf(parsed.data),
      prefix: scope === 'cluster' ? `frontmcp:cluster:${kind}:` : `frontmcp:${kind}:${nodeOs().hostname()}:`,
      fallback: 'error',
    };
  }
  const home = getEnv('FRONTMCP_HOME') || nodePath().join(nodeOs().homedir(), '.frontmcp');
  return {
    type: 'sqlite',
    sqlite: { path: nodePath().join(home, 'duties.sqlite') },
    prefix: `frontmcp:${kind}:`,
    fallback: 'error',
  };
}

/** What names a duty or a worker of a server in this process, whatever its scope. */
export function nameKey(name: string, serverName: string): string {
  return [serverName, name].map(encodeURIComponent).join(':');
}

/** One lease per server name and duty or worker; a workspace one is also per project root. */
export function leaseKey(name: string, scope: LeaseScope, serverName: string): string {
  const key = nameKey(name, serverName);
  if (scope !== 'workspace') return key;
  const cwd = process.cwd();
  return `${key}:${sha256Hex(findProjectRoot(cwd) ?? cwd)}`;
}

/** A lease the app names (`scope: { key }`): one per server name, duty and key, among the processes of a machine. */
export function keyedLeaseKey(name: string, key: string, serverName: string): string {
  return `${nameKey(name, serverName)}:key:${sha256Hex(key)}`;
}

/** Open the lease store, creating its SQLite file owner-only first. */
export async function openLeaseStore(config: StorageConfig): Promise<RootStorage> {
  if (config.sqlite) await prepareLeaseFile(config.sqlite.path);
  return createStorage(config);
}

/** Create the lease file and its folder owner-only, and refuse a folder (or one above it) another user can write to. */
async function prepareLeaseFile(file: string): Promise<void> {
  const directory = nodePath().dirname(file);
  await mkdir(directory, { recursive: true, mode: OWNER_ONLY_DIRECTORY });
  if (process.platform !== 'win32') {
    const realDirectory = await realpath(directory);
    const replaceable =
      (await findReplaceableDirectory(directory)) ??
      (realDirectory === directory ? undefined : await findReplaceableDirectory(realDirectory));
    if (replaceable) throw new UnsafeDutyStoreError(replaceable.directory, replaceable.mode, replaceable.ownerUid);
    const { mode } = await stat(realDirectory);
    if (mode & GROUP_OR_OTHER_WRITE) throw new UnsafeDutyStoreError(directory, mode);
  }
  await writeFile(file, '', { mode: OWNER_ONLY_FILE, flag: 'a' });
}

/** The class that holds each key in this process, and how many of its instances started. */
export class LeaseClaims {
  private readonly claims = new Map<string, { type: unknown; typeName: string; instances: number }>();

  /**
   * Take `key` for `type`: another class with the same key would be a second duty or worker of that name.
   *
   * @returns The name of the other class that holds `key`, in which case nothing was taken
   */
  claim(key: string, type: { name: string }): string | undefined {
    const claim = this.claims.get(key);
    if (claim && claim.type !== type) return claim.typeName;
    this.claims.set(key, { type, typeName: type.name, instances: (claim?.instances ?? 0) + 1 });
    return undefined;
  }

  /** Drop one started instance's hold on `key`, freeing the key once none is left. */
  release(key: string): void {
    const claim = this.claims.get(key);
    if (!claim) return;
    claim.instances--;
    if (claim.instances === 0) this.claims.delete(key);
  }
}
