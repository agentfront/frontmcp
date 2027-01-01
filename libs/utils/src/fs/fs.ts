/**
 * File system utilities for common async operations.
 *
 * Provides Promise-based wrappers for file system operations.
 *
 * **Note:** These functions are Node.js only and will throw an error
 * if called in a browser environment.
 */

import { assertNode } from '../crypto/runtime';

// Lazy-loaded Node.js modules to avoid import errors in browser
let _fsp: typeof import('fs').promises | null = null;
let _fs: typeof import('fs') | null = null;
let _spawn: typeof import('child_process').spawn | null = null;

function getFsp(): typeof import('fs').promises {
  if (!_fsp) {
    assertNode('File system operations');
    _fsp = require('fs').promises;
  }
  return _fsp as typeof import('fs').promises;
}

function getFs(): typeof import('fs') {
  if (!_fs) {
    assertNode('File system operations');
    _fs = require('fs');
  }
  return _fs as typeof import('fs');
}

function getSpawn(): typeof import('child_process').spawn {
  if (!_spawn) {
    assertNode('Child process operations');
    _spawn = require('child_process').spawn;
  }
  return _spawn as typeof import('child_process').spawn;
}

/**
 * Lazily resolve `child_process.spawn` for callers that need to spawn a
 * detached worker (CLI task runners, dev-server supervisors, etc.). Throws
 * via `assertNode` on non-Node runtimes.
 *
 * **Node.js only.** Exposed so consumers have a single place to reach `spawn`
 * without a top-level `import 'node:child_process'` that V8 isolates would
 * choke on. A worker that should be reapable once its owner dies is spawned
 * with `spawnOwned` instead (as `CliTaskRunner` in the SDK does).
 */
export function getSpawnFn(): typeof import('child_process').spawn {
  return getSpawn();
}

// fs.constants.F_OK is always 0 in Node.js - define locally to avoid lazy-load in fileExists
const F_OK = 0;

/**
 * Read a file's contents as a string.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param p - Path to file
 * @param encoding - Encoding (default 'utf8')
 * @returns File contents as string
 *
 * @example
 * const content = await readFile('/path/to/file.txt');
 */
export async function readFile(p: string, encoding: BufferEncoding = 'utf8'): Promise<string> {
  const fsp = getFsp();
  return fsp.readFile(p, encoding);
}

/**
 * Read a file's contents as a string synchronously.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * Use this only when async operations are not possible (e.g., module initialization).
 * Prefer the async `readFile` function in most cases.
 *
 * @param p - Path to file
 * @param encoding - Encoding (default 'utf8')
 * @returns File contents as string
 *
 * @example
 * const content = readFileSync('/path/to/file.txt');
 */
export function readFileSync(p: string, encoding: BufferEncoding = 'utf8'): string {
  const fs = getFs();
  return fs.readFileSync(p, encoding);
}

/**
 * Read a file's contents as a Buffer.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param p - Path to file
 * @returns File contents as Buffer
 *
 * @example
 * const buffer = await readFileBuffer('/path/to/file.bin');
 */
export async function readFileBuffer(p: string): Promise<Buffer> {
  const fsp = getFsp();
  return fsp.readFile(p);
}

/**
 * Write content to a file.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param p - Path to write to
 * @param content - Content to write
 * @param options - Optional mode (permissions, applied when the file is created) and flag (e.g. `'a'` to append)
 *
 * @example
 * await writeFile('/path/to/file.txt', 'hello', { mode: 0o600 });
 */
export async function writeFile(p: string, content: string, options?: { mode?: number; flag?: string }): Promise<void> {
  const fsp = getFsp();
  await fsp.writeFile(p, content, { encoding: 'utf8', mode: options?.mode, flag: options?.flag });
}

/**
 * Write content to a file in one step: it goes to a uniquely named file in the same directory, which is then
 * renamed over `p`. A reader of `p` sees the old content or the new content, never a partly written file.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param p - Path to write to
 * @param content - Content to write
 * @param options - Optional mode (permissions) for the written file
 *
 * @example
 * await writeFileAtomic('/path/to/cache/bundle.mjs', source);
 */
export async function writeFileAtomic(p: string, content: string, options?: { mode?: number }): Promise<void> {
  const fsp = getFsp();
  const { randomBytes } = require('crypto') as typeof import('crypto');
  const pendingPath = `${p}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(pendingPath, content, { encoding: 'utf8', mode: options?.mode, flag: 'wx' });
    await fsp.rename(pendingPath, p);
  } catch (error) {
    await fsp.unlink(pendingPath).catch(() => undefined);
    throw error;
  }
}

/**
 * Append content to a file, creating the file when it is missing.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param p - Path to append to
 * @param content - Content to append
 * @param options - The mode (permissions) a file created here gets, e.g. 0o600
 */
export async function appendFile(p: string, content: string, options?: { mode?: number }): Promise<void> {
  const fsp = getFsp();
  await fsp.appendFile(p, content, { encoding: 'utf8', mode: options?.mode });
}

/**
 * Create a directory with optional mode (permissions).
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param p - Path to directory
 * @param options - Optional recursive and mode settings
 *
 * @example
 * await mkdir('/path/to/dir', { recursive: true, mode: 0o700 });
 */
export async function mkdir(p: string, options?: { recursive?: boolean; mode?: number }): Promise<void> {
  const fsp = getFsp();
  await fsp.mkdir(p, options);
}

/**
 * Ensure a directory exists, creating it recursively if needed (synchronous).
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * Use this only when async operations are not possible (e.g., a synchronous
 * constructor that must open a file path before the first I/O). Prefer the
 * async `ensureDir` in most cases.
 *
 * @param p - Path to directory
 * @param options - `mode` of every directory this call creates (existing ones keep theirs)
 *
 * @example
 * ensureDirSync('/path/to/new/directory');
 * ensureDirSync('/path/to/private/directory', { mode: 0o700 });
 */
export function ensureDirSync(p: string, options?: { mode?: number }): void {
  const fs = getFs();
  fs.mkdirSync(p, { recursive: true, ...(options?.mode !== undefined ? { mode: options.mode } : {}) });
}

/** Access bits of the group and of others. */
const GROUP_AND_OTHER_BITS = 0o077;

/**
 * Make `p` a file only its owner can read or write (synchronous): created with mode 0600 when it is missing, and
 * an existing regular file this process owns loses the access its group and others have. A symbolic link, or a
 * file another user owns, is left as it is. On Windows the file is only created.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param p - Path to the file
 *
 * @example
 * ensureOwnerOnlyFileSync('/var/lib/app/sessions.sqlite');
 */
export function ensureOwnerOnlyFileSync(p: string): void {
  const fs = getFs();
  let file: import('fs').Stats;
  try {
    file = fs.lstatSync(p);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    fs.closeSync(fs.openSync(p, 'a', 0o600));
    return;
  }
  if (file.isFile()) closeToOthers(p, file);
}

/**
 * Make `p` a directory only its owner can list or enter (synchronous): created with mode 0700 when it is missing (and
 * the directories above it with the default mode), and an existing directory this process owns loses the access its
 * group and others have. A symbolic link, or a directory another user owns, is left as it is. On Windows the directory
 * is only created.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param p - Path to the directory
 *
 * @example
 * ensureOwnerOnlyDirSync('/home/ann/.frontmcp/logs');
 */
export function ensureOwnerOnlyDirSync(p: string): void {
  const fs = getFs();
  const { dirname } = require('path') as typeof import('path');
  ensureDirSync(dirname(p));
  ensureDirSync(p, { mode: 0o700 });
  const directory = fs.lstatSync(p);
  if (directory.isDirectory()) closeToOthers(p, directory);
}

/** Takes the access of the group and others from a file or directory of this user. */
function closeToOthers(p: string, { mode, uid }: import('fs').Stats): void {
  if (process.platform === 'win32' || uid !== process.getuid?.()) return;
  if (mode & GROUP_AND_OTHER_BITS) getFs().chmodSync(p, mode & 0o700);
}

/** A directory whose entries another user could replace: `ownerUid` when another user owns it. */
export interface ReplaceableDirectorySync {
  directory: string;
  mode: number;
  ownerUid?: number;
}

/** Whom {@link findReplaceableDirectorySync} trusts beside the user of the process and root. */
export interface TrustedOwnersSync {
  /** Whether a directory or a link of this user counts as one of the process. */
  isTrustedUser?(uid: number): boolean;
  /** Whether nobody else can write to `directory` by its group bits, so that they count as the access of its user. */
  isTrustedGroup?(gid: number, directory: string): boolean;
}

/**
 * The first of `start` and the directories above it that another user (not root) owns, or reaches through a link
 * another user owns, or that the group or others can write without the sticky bit (synchronous). POSIX only.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param start - The directory to start from
 * @param trusted - Users and groups that are no other user; none by default
 * @returns The directory, or undefined when no directory on the way up can be replaced by another user
 */
export function findReplaceableDirectorySync(
  start: string,
  { isTrustedUser = () => false, isTrustedGroup = () => false }: TrustedOwnersSync = {},
): ReplaceableDirectorySync | undefined {
  const fs = getFs();
  const { dirname, resolve } = require('path') as typeof import('path');
  const isOtherUser = (uid: number): boolean => uid !== 0 && uid !== process.getuid?.() && !isTrustedUser(uid);
  // Absolute first: the dirname of a relative path stops at '.', short of the folders above it
  for (let directory = resolve(start); ; directory = dirname(directory)) {
    const link = fs.lstatSync(directory);
    if (link.isSymbolicLink() && isOtherUser(link.uid)) return { directory, mode: link.mode, ownerUid: link.uid };
    const { mode, uid, gid } = fs.statSync(directory);
    if (isOtherUser(uid)) return { directory, mode, ownerUid: uid };
    const isOpen = (mode & 0o002) !== 0 || ((mode & 0o020) !== 0 && !isTrustedGroup(gid, directory));
    if (isOpen && !(mode & 0o1000)) return { directory, mode };
    if (dirname(directory) === directory) return undefined;
  }
}

/**
 * Rename/move a file or directory.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param oldPath - Current path
 * @param newPath - New path
 *
 * @example
 * await rename('/path/to/old.txt', '/path/to/new.txt');
 */
export async function rename(oldPath: string, newPath: string): Promise<void> {
  const fsp = getFsp();
  await fsp.rename(oldPath, newPath);
}

/**
 * Give an existing file a second name, which fails with `EEXIST` where that name is taken.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param existingPath - The file
 * @param newPath - Its second name
 *
 * @example
 * await link('/path/to/claim.tmp', '/path/to/claim.json');
 */
export async function link(existingPath: string, newPath: string): Promise<void> {
  const fsp = getFsp();
  await fsp.link(existingPath, newPath);
}

/**
 * Delete a file.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param p - Path to file to delete
 *
 * @example
 * await unlink('/path/to/file.txt');
 */
export async function unlink(p: string): Promise<void> {
  const fsp = getFsp();
  await fsp.unlink(p);
}

/**
 * Check if a file exists asynchronously.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param p - Path to check
 * @returns true if file exists, false otherwise
 *
 * @example
 * await fileExists('/path/to/file.txt') // true or false
 */
export async function fileExists(p: string): Promise<boolean> {
  try {
    const fsp = getFsp();
    await fsp.access(p, F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Check whether a file or directory exists, synchronously.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * Use this only where async is not possible (e.g. resolving a command line
 * before a synchronous `spawn`). Prefer {@link fileExists} otherwise.
 *
 * @param p - Path to check
 * @returns true if the path exists, false otherwise
 *
 * @example
 * fileExistsSync('/path/to/file.txt') // true or false
 */
export function fileExistsSync(p: string): boolean {
  return getFs().existsSync(p);
}

/** Whether `p` is known to be missing: a check that fails another way (no access, a timeout) can't tell. */
export function isMissingSync(p: string): boolean {
  try {
    getFs().statSync(p);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

/**
 * Read and parse a JSON file.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param jsonPath - Path to JSON file
 * @returns Parsed JSON content, or null if file doesn't exist or is invalid
 *
 * @example
 * const config = await readJSON<Config>('/path/to/config.json');
 */
export async function readJSON<T = unknown>(jsonPath: string): Promise<T | null> {
  try {
    const fsp = getFsp();
    const buf = await fsp.readFile(jsonPath, 'utf8');
    return JSON.parse(buf) as T;
  } catch {
    return null;
  }
}

/**
 * Write an object to a JSON file with pretty formatting.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param p - Path to write to
 * @param obj - Object to serialize
 *
 * @example
 * await writeJSON('/path/to/output.json', { key: 'value' });
 */
export async function writeJSON(p: string, obj: unknown): Promise<void> {
  const fsp = getFsp();
  await fsp.writeFile(p, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

/**
 * Ensure a directory exists, creating it recursively if needed.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param p - Path to directory
 *
 * @example
 * await ensureDir('/path/to/new/directory');
 */
export async function ensureDir(p: string): Promise<void> {
  const fsp = getFsp();
  await fsp.mkdir(p, { recursive: true });
}

/**
 * Get file/directory stats.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param p - Path to file or directory
 * @returns Stats object with isDirectory(), isFile(), etc.
 *
 * @example
 * const stats = await stat('/path/to/file');
 * if (stats.isDirectory()) { ... }
 */
export async function stat(p: string): Promise<import('fs').Stats> {
  const fsp = getFsp();
  return fsp.stat(p);
}

/**
 * Get file/directory stats without following a symlink.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param p - Path to file, directory, socket or symlink
 * @returns Stats of the entry itself (isSocket(), isSymbolicLink(), mode, uid, ...)
 *
 * @example
 * const stats = await lstat('/tmp/app.sock');
 * if (stats.isSocket()) { ... }
 */
export async function lstat(p: string): Promise<import('fs').Stats> {
  const fsp = getFsp();
  return fsp.lstat(p);
}

/**
 * Change the permission bits of a file or directory.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param p - Path to file or directory
 * @param mode - Permission bits, e.g. 0o600
 *
 * @example
 * await chmod('/tmp/app.sock', 0o600);
 */
export async function chmod(p: string, mode: number): Promise<void> {
  const fsp = getFsp();
  await fsp.chmod(p, mode);
}

/** Link type accepted by {@link symlink}; only meaningful on Windows. */
export type SymlinkType = 'dir' | 'file' | 'junction';

/**
 * Create a symbolic link at `linkPath` pointing to `target`.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param target - Path the symlink should point to
 * @param linkPath - Where to create the symlink
 * @param type - Windows link type. `dir` and `file` need elevation or Developer
 * Mode there, while `junction` does not (directories only, absolute target).
 * Ignored on POSIX.
 *
 * @example
 * await symlink('/etc/hosts', '/tmp/hosts-link');
 * await symlink(dir, link, process.platform === 'win32' ? 'junction' : 'dir');
 */
export async function symlink(target: string, linkPath: string, type?: SymlinkType): Promise<void> {
  const fsp = getFsp();
  await fsp.symlink(target, linkPath, type);
}

/**
 * Resolve a path, following symbolic links to their final target.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * Unlike `pathResolve`, this returns the canonical path with symlinks
 * resolved, which is what callers need when validating that a path stays
 * inside a trusted root (`startsWith` checks on `pathResolve` are
 * symlink-bypassable).
 *
 * @param p - Path to resolve
 * @returns Canonical absolute path with symlinks resolved
 *
 * @example
 * const real = await realpath('/var/log/app.log');
 */
export async function realpath(p: string): Promise<string> {
  const fsp = getFsp();
  return fsp.realpath(p);
}

/**
 * Copy a file.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param src - Source path
 * @param dest - Destination path
 *
 * @example
 * await copyFile('/path/to/src', '/path/to/dest');
 */
export async function copyFile(src: string, dest: string): Promise<void> {
  const fsp = getFsp();
  await fsp.copyFile(src, dest);
}

/**
 * Copy a file or directory recursively.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param src - Source path
 * @param dest - Destination path
 * @param options - Copy options; `dereference` copies the files symlinks point to instead of the links,
 *   and `filter` returns false for a path to leave it (and, for a folder, its contents) out
 *
 * @example
 * await cp('/path/to/src', '/path/to/dest', { recursive: true });
 */
export async function cp(
  src: string,
  dest: string,
  options?: {
    recursive?: boolean;
    dereference?: boolean;
    filter?: (source: string, destination: string) => boolean | Promise<boolean>;
  },
): Promise<void> {
  const fsp = getFsp();
  await fsp.cp(src, dest, options);
}

/**
 * List directory contents.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param p - Path to directory
 * @returns Array of file/directory names
 *
 * @example
 * const files = await readdir('/path/to/dir');
 */
export async function readdir(p: string): Promise<string[]> {
  const fsp = getFsp();
  return fsp.readdir(p);
}

/**
 * List directory contents synchronously.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * Use this only when async operations are not possible (e.g., per-scrape
 * synchronous metrics collectors). Prefer the async `readdir` in most cases.
 *
 * @param p - Path to directory
 * @returns Array of file/directory names
 *
 * @example
 * const files = readdirSync('/proc/self/fd');
 */
export function readdirSync(p: string): string[] {
  const fs = getFs();
  return fs.readdirSync(p);
}

/**
 * Remove a file or directory recursively.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param p - Path to remove
 * @param options - Optional recursive flag
 *
 * @example
 * await rm('/path/to/dir', { recursive: true });
 */
export async function rm(p: string, options?: { recursive?: boolean; force?: boolean }): Promise<void> {
  const fsp = getFsp();
  await fsp.rm(p, options);
}

/**
 * Check if a directory is empty.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param dir - Path to directory
 * @returns true if directory is empty or doesn't exist
 *
 * @example
 * await isDirEmpty('/path/to/directory') // true or false
 */
export async function isDirEmpty(dir: string): Promise<boolean> {
  try {
    const fsp = getFsp();
    const items = await fsp.readdir(dir);
    return items.length === 0;
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return true;
    throw e;
  }
}

/**
 * Create a temporary directory with a unique name.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param prefix - Directory prefix
 * @returns Path to the created directory
 *
 * @example
 * const tmpDir = await mkdtemp('/tmp/myapp-');
 */
export async function mkdtemp(prefix: string): Promise<string> {
  const fsp = getFsp();
  return fsp.mkdtemp(prefix);
}

/**
 * Check if a file or directory is accessible.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param p - Path to check
 * @param mode - Access mode (default F_OK for existence check)
 * @throws Error if path is not accessible
 *
 * @example
 * await access('/path/to/file'); // throws if not accessible
 */
export async function access(p: string, mode?: number): Promise<void> {
  const fsp = getFsp();
  await fsp.access(p, mode ?? F_OK);
}

/**
 * Run a command as a child process.
 *
 * **Node.js only** - throws an error if called in browser.
 *
 * @param cmd - Command to run
 * @param args - Command arguments
 * @param opts - Options including cwd
 * @returns Promise that resolves when command completes successfully
 * @throws Error if command exits with non-zero code, or an `AbortError` once a child stopped by `signal` has exited
 *
 * @example
 * await runCmd('npm', ['install'], { cwd: '/project' });
 */
export function runCmd(
  cmd: string,
  args: string[],
  opts: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    /**
     * Pass `args` to the child unquoted (Windows only). Set it when the arguments
     * are already quoted for `cmd.exe /d /s /c`; ignored on other platforms.
     */
    windowsVerbatimArguments?: boolean;
    /**
     * Stops the child: when it aborts, the child gets the abort reason when that is a signal name such as
     * `'SIGINT'`, else `SIGTERM`, then `SIGKILL` if it is still running `killTimeoutMs` later. The promise
     * settles only once the child has exited, so nothing the child does comes after it.
     */
    signal?: AbortSignal;
    /** How long a stopped child has to exit before it gets `SIGKILL`. Default 5000. */
    killTimeoutMs?: number;
  } = {},
): Promise<void> {
  const { signal, killTimeoutMs = 5000, ...spawnOpts } = opts;
  const spawn = getSpawn();
  return new Promise((resolve, reject) => {
    const stopped = (): Error =>
      Object.assign(new Error(`${cmd} was stopped`), { name: 'AbortError', cause: signal?.reason });
    if (signal?.aborted) {
      reject(stopped());
      return;
    }
    const child = spawn(cmd, args, { stdio: 'inherit', shell: false, ...spawnOpts });
    let forceKill: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => {
      const reason: unknown = signal?.reason;
      const name = typeof reason === 'string' && /^SIG[A-Z0-9]+$/.test(reason) ? reason : 'SIGTERM';
      try {
        child.kill(name as NodeJS.Signals);
      } catch {
        child.kill('SIGTERM');
      }
      forceKill = setTimeout(() => child.kill('SIGKILL'), killTimeoutMs);
    };
    const settle = (): void => {
      clearTimeout(forceKill);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('close', (code) => {
      settle();
      if (signal?.aborted) reject(stopped());
      else if (code === 0) resolve();
      else reject(new Error(`${cmd} exited with code ${code}`));
    });
    child.on('error', (err) => {
      settle();
      reject(err);
    });
  });
}

/**
 * Handle returned by {@link watchFile}. `close()` stops the watch and is safe
 * to call multiple times. `onError` registers an error handler — useful for
 * platforms (Linux watch-count limits, network filesystems) that surface
 * mid-stream failures.
 */
export interface FileWatcherHandle {
  close(): void;
  onError(handler: (err: Error) => void): void;
}

/** Options for {@link watchFile}. Mirrors a subset of Node `fs.watch`. */
export interface WatchFileOptions {
  /** Watch a directory recursively. Node-specific; default false. */
  recursive?: boolean;
}

/** Callback fired on each filesystem change event. */
export type WatchFileListener = (eventType: 'rename' | 'change', filename: string | null) => void;

/**
 * Watch a file or directory for changes. Returns a handle the caller closes
 * to stop watching.
 *
 * Accepts either a no-arg listener (the simple case) or one that receives
 * the Node-shaped `(eventType, filename)` pair — both are tolerated so
 * shallow callers stay terse while filesystem-walking callers get the full
 * signal.
 *
 * **Node.js only** — calls `assertNode` at invocation time. Build-time env
 * selection (`frontmcp build --target <env>`) keeps this off non-Node
 * targets; runtime callers in V8 isolates will hit the assertion.
 */
export function watchFile(
  p: string,
  onChange: WatchFileListener | (() => void),
  options?: WatchFileOptions,
): FileWatcherHandle {
  const fs = getFs();
  const watcher = fs.watch(p, { persistent: false, recursive: options?.recursive === true }, (eventType, filename) => {
    // Accept both shapes — Node's listener gets `(eventType, filename)`;
    // older callers passed a no-arg `() => void`. The no-arg case still
    // works because JS ignores extra arguments.
    (onChange as WatchFileListener)(eventType as 'rename' | 'change', filename);
  });
  return {
    close(): void {
      watcher.close();
    },
    onError(handler: (err: Error) => void): void {
      watcher.on('error', handler);
    },
  };
}
