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
 *   2. File persistence at `.frontmcp/machine-id` (dev mode): a symbolic link, or a file another user
 *      owns or can write, is ignored with a warning; a new file is created exclusively with mode 0600
 *   3. Random UUID (production)
 */

import { randomUUID } from '../crypto';
import { isBrowser, isNode } from '../crypto/runtime';

// Use process.env directly for IIFE (runs at module load — cannot rely on lazy #env alias)
function getEnvDirect(key: string): string | undefined {
  return typeof process !== 'undefined' ? process.env[key] : undefined;
}

function isProductionDirect(): boolean {
  return getEnvDirect('NODE_ENV') === 'production';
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
 * What the dev machine-id file held: an id, nothing (missing), content to replace (a regular file of this
 * user that holds no id), or a file that is not trusted, which is neither read nor written.
 */
type LoadedMachineId = { id: string } | { replace: boolean };

const UNTRUSTED: LoadedMachineId = { replace: false };

/**
 * Why the machine-id file is not trusted, or undefined when it is: a symbolic link (reading it would follow
 * the link, writing it would write wherever it points), something other than a regular file, a file owned by
 * another user, or one that users other than its owner can write. Another local user who can write to the
 * working directory could otherwise choose this process's machine id, which keys dev session ids.
 */
function untrustedReason(stats: import('fs').Stats): string | undefined {
  if (stats.isSymbolicLink()) return 'it is a symbolic link';
  if (!stats.isFile()) return 'it is not a regular file';
  // Ownership and permission bits mean little on Windows, which has no getuid()
  if (typeof process === 'undefined' || typeof process.getuid !== 'function') return undefined;
  if (stats.uid !== process.getuid()) return 'it is owned by another user';
  if ((stats.mode & 0o022) !== 0) return 'users other than its owner can write it';
  return undefined;
}

function loadMachineIdSync(): LoadedMachineId {
  if (!isDevPersistenceEnabled()) return UNTRUSTED;

  const machineIdPath = resolveMachineIdPath();
  let fs: typeof import('fs') | undefined;
  let fd: number | undefined;
  try {
    fs = require('fs') as typeof import('fs');
    const linkReason = untrustedReason(fs.lstatSync(machineIdPath));
    if (linkReason) {
      console.warn(`[MachineId] Ignoring ${machineIdPath}: ${linkReason}. A random machine id is used instead.`);
      return UNTRUSTED;
    }
    // O_NOFOLLOW: a symbolic link put in its place since the check is refused, not followed
    fd = fs.openSync(machineIdPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const reason = untrustedReason(fs.fstatSync(fd));
    if (reason) {
      console.warn(`[MachineId] Ignoring ${machineIdPath}: ${reason}. A random machine id is used instead.`);
      return UNTRUSTED;
    }
    const content = fs.readFileSync(fd, 'utf8').trim();
    if (/^[0-9a-f-]{32,36}$/i.test(content)) return { id: content };
    console.warn(`[MachineId] Invalid format at ${machineIdPath}, will regenerate`);
    return { replace: true };
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { replace: true };
    if (code === 'ELOOP') {
      console.warn(
        `[MachineId] Ignoring ${machineIdPath}: it is a symbolic link. A random machine id is used instead.`,
      );
      return UNTRUSTED;
    }
    console.warn(`[MachineId] Failed to load from ${machineIdPath}: ${(error as Error).message}`);
    return UNTRUSTED;
  } finally {
    if (fd !== undefined) fs?.closeSync(fd);
  }
}

/**
 * Write a new machine id file, readable and writable by this user only. It is created exclusively
 * (`wx`, O_CREAT|O_EXCL), so nothing that exists at the path is written through, a symbolic link included;
 * a regular file of this user that held no id is removed first.
 */
function saveMachineIdAsync(machineId: string, replaceExisting: boolean): void {
  if (!isDevPersistenceEnabled()) return;

  const machineIdPath = resolveMachineIdPath();
  const path = require('path') as typeof import('path');
  const dir = path.dirname(machineIdPath);

  (async () => {
    try {
      const fsp = require('fs').promises as typeof import('fs/promises');
      await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
      if (replaceExisting) {
        const existing = await fsp.lstat(machineIdPath).catch(() => undefined);
        if (existing && !untrustedReason(existing)) await fsp.unlink(machineIdPath);
      }
      const file = await fsp.open(machineIdPath, 'wx', 0o600);
      try {
        await file.writeFile(machineId);
      } finally {
        await file.close();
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
  const loaded = loadMachineIdSync();
  if ('id' in loaded) return loaded.id;
  const newId = randomUUID();
  if (loaded.replace) saveMachineIdAsync(newId, true);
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
