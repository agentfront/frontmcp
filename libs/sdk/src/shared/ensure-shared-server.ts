import * as path from 'node:path';

import { deriveSharedServerKeys } from '@frontmcp/auth';
import { getSpawnFn, randomBytes, type BridgeLogger } from '@frontmcp/utils';

import { SharedServerStartError } from '../errors/shared-server.errors';
import {
  fetchAfterIdentity,
  httpEndpoint,
  identifySharedServer,
  requestSharedServerDrain,
  unixEndpoint,
  type SharedEndpoint,
} from './shared-endpoint';
import { readServerRecord, type SharedServerFiles, type SharedServerRecord } from './shared-files';
import type { SharedServerTransport } from './shared-server.options';
import { compareSharedVersions } from './shared-version';
import type { SharedStartLock } from './start-lock';

/** Set on the process a session starts: the key that process serves instead of attaching to it. */
export const SHARED_SERVE_ENV = 'FRONTMCP_SHARED_SERVE';
/** Set beside it: the holder of the start lock the session took, which the server keeps until its record is written. */
export const SHARED_START_LOCK_ENV = 'FRONTMCP_SHARED_START_LOCK';

const POLL_MS = 100;
/** `--inspect`, `--inspect-brk` and `--inspect-wait`: the server outlives the session that was being debugged. */
const INSPECTOR_FLAG = /^--inspect(-brk|-wait)?(=|$)/;

/** A server process a session started; `exitReason` is set once it can no longer come up. */
export interface SpawnedServer {
  readonly exitReason: string | undefined;
}

export interface AttachedSharedServer {
  url: string;
  token: string;
  pid: number;
  /** The version the server proved it runs. */
  version: string;
  endpoint: SharedEndpoint;
  /** Sends the session's requests; over loopback HTTP, each only once the endpoint proved its identity again. */
  fetch: typeof fetch;
}

/** The session attached to the key's server, or it runs the server itself, for the reason given. */
export type SharedServerAttachment = { server: AttachedSharedServer } | { embedded: string };

export interface StartLockHandle {
  lock: SharedStartLock;
  close(): Promise<void>;
}

export interface EnsureSharedServerOptions {
  key: string;
  transport: SharedServerTransport;
  files: SharedServerFiles;
  /** The session's own `info.name`: it attaches to, or replaces, only a server of that name. */
  name: string;
  /** The session's own version: it never attaches to an older server. */
  version: string;
  /** Whether it drains an older server and starts its own, instead of running the server itself. */
  replaceOlder: boolean;
  /** How long it may take, including starting or replacing a server. */
  budgetMs: number;
  /** Whether it may start, or replace, a server; without it, it only attaches to one that runs. @default true */
  mayStart?: boolean;
  /** Whether the server it starts runs its own version, so it may drain an older one first: only its own entry does. */
  startsOwnVersion?: boolean;
  openLock(): Promise<StartLockHandle>;
  spawnServer(startLockHolder: string): SpawnedServer;
  pollMs?: number;
  logger: Pick<BridgeLogger, 'warn'>;
}

/** A server that proved its identity, with the name and keys of its record. */
interface FoundServer {
  server: AttachedSharedServer;
  name: string;
  proofKey: Uint8Array;
}

function endpointOf(files: SharedServerFiles, record: SharedServerRecord): SharedEndpoint | undefined {
  if (record.transport === 'unix') return unixEndpoint(files.socketPath);
  return record.port === undefined ? undefined : httpEndpoint(record.port);
}

/** The recorded server once it proved its identity; a process that can't is logged once and sent nothing more. */
async function findRunning(
  options: EnsureSharedServerOptions,
  refused: Set<string>,
  timeoutMs: number,
): Promise<FoundServer | undefined> {
  const record = await readServerRecord(options.files);
  if (!record || record.transport !== options.transport) return undefined;
  const endpoint = endpointOf(options.files, record);
  if (!endpoint) return undefined;
  const { proofKey, token } = deriveSharedServerKeys(record.secret);
  const identified = await identifySharedServer(endpoint, proofKey, timeoutMs);
  if (identified.outcome === 'verified') {
    const send = record.transport === 'http' ? fetchAfterIdentity(endpoint, proofKey) : endpoint.fetch;
    const url = `${endpoint.baseUrl}${record.path}`;
    const server = { url, token, pid: record.pid, version: identified.version, endpoint, fetch: send };
    return { server, name: record.name, proofKey };
  }
  if (identified.outcome === 'refused' && !refused.has(endpoint.id)) {
    refused.add(endpoint.id);
    options.logger.warn(
      `the process at ${endpoint.id} did not prove it is the shared server "${options.key}"; it was not sent the token`,
    );
  }
  return undefined;
}

/** Whether the session attaches to `found`, replaces it, or runs the server itself, and why. */
function skewOf(found: FoundServer, options: EnsureSharedServerOptions): { embedded: string } | 'attach' | 'replace' {
  if (found.name !== options.name) {
    return { embedded: 'its key is taken by a server of another info.name; give each server a key of its own' };
  }
  const { version } = found.server;
  const order = compareSharedVersions(version, options.version);
  if (order === undefined) {
    return {
      embedded: `the shared server runs version ${version}, which can't be ordered against this session's ${options.version}`,
    };
  }
  if (order >= 0) return 'attach';
  const older = `the shared server runs version ${version}, older than this session's ${options.version}`;
  if (!options.replaceOlder) return { embedded: `${older}, and replaceOlder is off` };
  // Draining it is safe only when the server started next is known to run a version the session takes
  if (options.startsOwnVersion === false) {
    return { embedded: `${older}, and the entry that would replace it may run an older one, so it is left running` };
  }
  return 'replace';
}

/**
 * Attach to the key's server once it proves its identity and a version no older than the session's. If none does,
 * the start lock's holder starts one; an older one it first asks to drain, and waits for it to go.
 */
export async function ensureSharedServer(options: EnsureSharedServerOptions): Promise<SharedServerAttachment> {
  const { key, budgetMs, pollMs = POLL_MS, mayStart = true } = options;
  const deadline = Date.now() + budgetMs;
  const remaining = (): number => Math.max(deadline - Date.now(), 1);
  const refused = new Set<string>();
  let handle: StartLockHandle | undefined;
  let holding = false;
  let spawned: SpawnedServer | undefined;
  let draining: FoundServer | undefined;
  try {
    for (;;) {
      const found = await findRunning(options, refused, remaining());
      const skew = found && skewOf(found, { ...options, replaceOlder: options.replaceOlder && mayStart });
      if (found && skew === 'attach') return { server: found.server };
      if (typeof skew === 'object') return skew;
      if (!mayStart) {
        if (Date.now() >= deadline) {
          return { embedded: `no server proved its identity within ${budgetMs} ms, and the session may not start one` };
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remaining())));
        continue;
      }
      handle ??= await options.openLock();
      holding = holding ? await handle.lock.renew() : await handle.lock.acquire();
      if (holding && found) {
        if (draining?.server.endpoint.id !== found.server.endpoint.id) {
          if (await requestSharedServerDrain(found.server, options.version)) draining = found;
        }
      } else if (holding && !spawned && !(await endpointHeld(options, draining, remaining()))) {
        spawned = options.spawnServer(handle.lock.holder);
      }
      if (spawned?.exitReason) {
        if (holding) throw new SharedServerStartError(key, spawned.exitReason);
        spawned = undefined;
      }
      if (Date.now() >= deadline) {
        throw new SharedServerStartError(key, `no server proved its identity within ${budgetMs} ms`);
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remaining())));
    }
  } finally {
    if (holding) await handle?.lock.release().catch(() => undefined);
    await handle?.close();
  }
}

/**
 * Whether a server still holds the endpoint the next one may need: one that agreed to drain, or, on the socket, one
 * that says it is exiting, as it does until its requests in flight finished, after it removed its record. Over loopback
 * HTTP an `exiting` answer counts only with the drained server's proof: any local process can listen on its port.
 */
async function endpointHeld(
  options: EnsureSharedServerOptions,
  drained: FoundServer | undefined,
  timeoutMs: number,
): Promise<boolean> {
  if (drained) {
    const identified = await identifySharedServer(drained.server.endpoint, drained.proofKey, timeoutMs);
    if (identified.outcome === 'verified') return true;
    return identified.outcome === 'exiting' && (identified.proven || options.transport === 'unix');
  }
  if (options.transport !== 'unix') return false;
  const { outcome } = await identifySharedServer(unixEndpoint(options.files.socketPath), randomBytes(32), timeoutMs);
  return outcome === 'exiting';
}

/** The session's Node flags and environment without what opens an inspector, in `execArgv` or `NODE_OPTIONS`. */
function withoutInspector(): { flags: string[]; env: NodeJS.ProcessEnv } {
  const flags = process.execArgv.filter((flag) => !INSPECTOR_FLAG.test(flag));
  const nodeOptions = process.env['NODE_OPTIONS'];
  if (!nodeOptions?.includes('--inspect')) return { flags, env: { ...process.env } };
  const kept = nodeOptionsArguments(nodeOptions).filter((option) => !INSPECTOR_FLAG.test(option));
  return { flags, env: { ...process.env, NODE_OPTIONS: kept.map(nodeOptionsArgument).join(' ') } };
}

/** The arguments of `NODE_OPTIONS` as Node reads them: split at spaces, `"` quotes, `\` escaping inside quotes. */
function nodeOptionsArguments(nodeOptions: string): string[] {
  const options: string[] = [];
  let current: string | undefined;
  let quoted = false;
  for (let index = 0; index < nodeOptions.length; index++) {
    let character = nodeOptions[index];
    if (character === '\\' && quoted && index + 1 < nodeOptions.length) character = nodeOptions[++index];
    else if (character === ' ' && !quoted) {
      if (current !== undefined) options.push(current);
      current = undefined;
      continue;
    } else if (character === '"') {
      quoted = !quoted;
      current ??= '';
      continue;
    }
    current = (current ?? '') + character;
  }
  if (current !== undefined) options.push(current);
  return options;
}

/** One argument written for `NODE_OPTIONS`, quoted when it holds a space or a quote. */
function nodeOptionsArgument(option: string): string {
  return /[ "]/.test(option) || option === '' ? `"${option.replace(/[\\"]/g, '\\$&')}"` : option;
}

/**
 * Run this process's entry again detached as the key's server, or `entry`, from its own folder, when named. The server
 * gets the session's Node flags but those that open an inspector.
 */
export function spawnSharedServer(key: string, startLockHolder: string, entry?: string): SpawnedServer {
  const spawned: { exitReason: string | undefined } = { exitReason: undefined };
  const { flags, env } = withoutInspector();
  const args = entry ? [...flags, entry] : [...flags, ...process.argv.slice(1)];
  const child = getSpawnFn()(process.execPath, args, {
    cwd: entry ? path.dirname(entry) : process.cwd(),
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...env, [SHARED_SERVE_ENV]: key, [SHARED_START_LOCK_ENV]: startLockHolder },
  });
  child.once('error', (error) => {
    spawned.exitReason = `it could not be started (${error.message})`;
  });
  child.once('exit', (code, signal) => {
    spawned.exitReason ??= `it exited with ${signal ?? `code ${code}`}`;
  });
  child.unref();
  return spawned;
}
