/**
 * Machine ID Utility
 *
 * Single source of truth for the machine ID used across session management,
 * transport session affinity, and HA features.
 *
 * Resolution depends on deployment mode (set by `frontmcp build -t {target}`):
 *
 * **Distributed** (`FRONTMCP_DEPLOYMENT_MODE=distributed`):
 *   1. MACHINE_ID env var (explicit override)
 *   2. HOSTNAME env var (K8s pod name — auto-set by Kubernetes)
 *   3. os.hostname() (non-K8s distributed)
 *
 * **Serverless** (`FRONTMCP_DEPLOYMENT_MODE=serverless`):
 *   1. MACHINE_ID env var (explicit override)
 *   2. Random UUID (ephemeral — no file persistence)
 *
 * **Standalone** (default — `node` or `cli` build targets):
 *   1. MACHINE_ID env var (explicit override)
 *   2. File persistence at `.frontmcp/machine-id` (dev mode): only a regular file of this user's, in a folder of
 *      this user's, that no other user can write, never through a symbolic link; written with mode 0600
 *   3. Random UUID (production)
 */

import { randomUUID } from '../crypto';
import { isBrowser, isNode } from '../crypto/runtime';

// Use process.env directly for IIFE (runs at module load — cannot rely on lazy #env alias)
function getEnvDirect(key: string): string | undefined {
  return typeof process !== 'undefined' ? process.env[key] : undefined;
}

/** Development only with NODE_ENV `development` or `test`, or FRONTMCP_DEV=1 (and NODE_ENV not `production`). */
function isProductionDirect(): boolean {
  const env = getEnvDirect('NODE_ENV');
  if (env === 'production') return true;
  const devFlag = getEnvDirect('FRONTMCP_DEV');
  return env !== 'development' && env !== 'test' && devFlag !== '1' && devFlag !== 'true';
}

const DEFAULT_MACHINE_ID_PATH = '.frontmcp/machine-id';

function isDevPersistenceEnabled(): boolean {
  if (isBrowser()) return false;
  return !isProductionDirect();
}

function resolveMachineIdPath(): string {
  if (isBrowser()) return DEFAULT_MACHINE_ID_PATH;
  const path = require('path') as typeof import('path');
  const machineIdPath = getEnvDirect('MACHINE_ID_PATH') ?? DEFAULT_MACHINE_ID_PATH;
  const cwd = typeof process !== 'undefined' ? process.cwd() : '.';
  return path.isAbsolute(machineIdPath) ? machineIdPath : path.resolve(cwd, machineIdPath);
}

/**
 * What the machine id file at the path gives: the id it holds, and whether a new id may be written there. The file and
 * its folder must belong to this user, with no group or other write bit, and neither may be a symbolic link: a file
 * another local user planted (in a shared working directory, say) would choose the key of this server's dev sessions,
 * and a link would have the write land in a file it points at.
 */
interface MachineIdFile {
  id?: string;
  /** Whether a new id may be written: no file is there, or one of ours that holds no valid id. */
  writable: boolean;
  /** Whether a file of ours holding no valid id must be removed before the new one is written. */
  replace?: boolean;
}

type Fs = typeof import('fs');

/** Why a file or folder is refused, or undefined when it is this user's and only this user can write it. */
function refusalOf(stats: import('fs').Stats, kind: 'file' | 'folder'): string | undefined {
  if (stats.isSymbolicLink()) return `the ${kind} is a symbolic link`;
  if (kind === 'file' ? !stats.isFile() : !stats.isDirectory()) return `it is not a ${kind}`;
  const uid = typeof process !== 'undefined' && typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid === undefined) return undefined; // Windows: no POSIX owner or mode
  if (stats.uid !== uid) return `the ${kind} belongs to another user`;
  if ((stats.mode & 0o022) !== 0) return `other users can write the ${kind}`;
  return undefined;
}

function lstatOrUndefined(fs: Fs, path: string): import('fs').Stats | undefined {
  try {
    return fs.lstatSync(path);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function loadMachineIdSync(): MachineIdFile {
  if (!isDevPersistenceEnabled()) return { writable: false };

  const machineIdPath = resolveMachineIdPath();
  try {
    const fs = require('fs') as Fs;
    const path = require('path') as typeof import('path');
    const folder = lstatOrUndefined(fs, path.dirname(machineIdPath));
    const folderRefusal = folder && refusalOf(folder, 'folder');
    if (folderRefusal) {
      console.warn(`[MachineId] Ignoring ${machineIdPath}: ${folderRefusal}`);
      return { writable: false };
    }
    const file = lstatOrUndefined(fs, machineIdPath);
    if (!file) return { writable: true };
    const fileRefusal = refusalOf(file, 'file');
    if (fileRefusal) {
      console.warn(`[MachineId] Ignoring ${machineIdPath}: ${fileRefusal}`);
      return { writable: false };
    }
    // Opened without following a link, and checked again on the open file, so a swap after the lstat is not read
    const fd = fs.openSync(machineIdPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const opened = refusalOf(fs.fstatSync(fd), 'file');
      if (opened) {
        console.warn(`[MachineId] Ignoring ${machineIdPath}: ${opened}`);
        return { writable: false };
      }
      const content = fs.readFileSync(fd, 'utf8').trim();
      if (/^[0-9a-f-]{32,36}$/i.test(content)) return { id: content, writable: false };
    } finally {
      fs.closeSync(fd);
    }
    console.warn(`[MachineId] Invalid format at ${machineIdPath}, will regenerate`);
    return { writable: true, replace: true };
  } catch (error: unknown) {
    console.warn(`[MachineId] Failed to load from ${machineIdPath}: ${(error as Error).message}`);
    return { writable: false };
  }
}

function saveMachineIdAsync(machineId: string, replace = false): void {
  if (!isDevPersistenceEnabled()) return;

  const machineIdPath = resolveMachineIdPath();
  const path = require('path') as typeof import('path');
  const dir = path.dirname(machineIdPath);

  (async () => {
    try {
      const fsp = require('fs').promises as typeof import('fs/promises');
      await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
      if (replace) await fsp.unlink(machineIdPath);
      // Created here, never opened when something is already at the path: a link planted there is not followed
      const handle = await fsp.open(machineIdPath, 'wx', 0o600);
      try {
        await handle.writeFile(machineId);
      } finally {
        await handle.close();
      }
    } catch (error) {
      console.warn(`[MachineId] Failed to save to ${machineIdPath}: ${(error as Error).message}`);
    }
  })();
}

/** This host's name (`os.hostname()`), read when called; `undefined` outside Node. */
export function getHostname(): string | undefined {
  if (!isNode()) return undefined;
  try {
    return (require('os') as typeof import('os')).hostname();
  } catch {
    return undefined;
  }
}

/**
 * Resolve machine ID based on deployment mode.
 */
function computeMachineId(): string {
  // 0. Explicit override always wins
  const envMachineId = getEnvDirect('MACHINE_ID');
  if (envMachineId) return envMachineId;

  const deploymentMode = getEnvDirect('FRONTMCP_DEPLOYMENT_MODE');

  // 1. Distributed: use K8s pod name (HOSTNAME) or os.hostname()
  if (deploymentMode === 'distributed') {
    const hostname = getEnvDirect('HOSTNAME');
    if (hostname) return hostname;
    if (isNode()) {
      const os = require('os') as typeof import('os');
      return os.hostname();
    }
  }

  // 2. Serverless/Edge: ephemeral, no persistence
  if (deploymentMode === 'serverless') {
    return randomUUID();
  }

  // 3. Standalone: file persistence in dev, random in prod (default behavior)
  const file = loadMachineIdSync();
  if (file.id) return file.id;
  const newId = randomUUID();
  if (file.writable) saveMachineIdAsync(newId, file.replace);
  return newId;
}

/**
 * Lazily-computed, memoized machine ID.
 *
 * Computed on first {@link getMachineId} call rather than at module load.
 * V8-isolate runtimes (Cloudflare Workers) FORBID generating random values or
 * I/O in global (module-eval) scope — an eager `randomUUID()` here crashed the
 * Worker at startup. Deferring to first use keeps the resolution identical on
 * Node while making the module import side-effect-free.
 */
let cachedMachineId: string | undefined;

/** Process-wide override set by `setMachineIdOverride()` for session continuity */
let machineIdOverride: string | undefined;

/**
 * Get the current machine ID.
 * Returns the override (if set via `setMachineIdOverride`) or the lazily
 * computed-and-memoized value.
 */
export function getMachineId(): string {
  if (machineIdOverride !== undefined) return machineIdOverride;
  if (cachedMachineId === undefined) {
    cachedMachineId = computeMachineId();
  }
  return cachedMachineId;
}

/**
 * Set a process-wide machine ID override.
 * Pass `undefined` to clear the override and revert to the computed value.
 */
export function setMachineIdOverride(id: string | undefined): void {
  machineIdOverride = id;
}
