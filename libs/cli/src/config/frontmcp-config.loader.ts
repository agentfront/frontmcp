/**
 * FrontMCP Config Loader
 *
 * Loads `frontmcp.config.(json|js|ts|mjs|cjs)` from a directory.
 * Falls back to deriving minimal config from package.json.
 */

import {
  basename,
  dirname,
  fileExists,
  findReplaceableDirectorySync,
  isAbsolute,
  lstat,
  pathJoin,
  pathResolve,
  pathToFileURL,
  readFile,
  realpath,
  stat,
  type TrustedOwnersSync,
} from '@frontmcp/utils';

import { frontmcpConfigSchema, type FrontMcpConfigParsed } from './frontmcp-config.schema';
import type { DeploymentTarget, FrontMcpConfig } from './frontmcp-config.types';
import {
  ACL_READER,
  groupNumbers,
  hasOtherAccounts,
  isPrivateGroup,
  MAC_ACL_READER,
  pathsWithoutNamedEntries,
  pathsWithoutOtherWriters,
  readAccounts,
} from './private-group';

export const CONFIG_FILENAMES = [
  'frontmcp.config.ts',
  'frontmcp.config.js',
  'frontmcp.config.json',
  'frontmcp.config.mjs',
  'frontmcp.config.cjs',
];

/** Whom a config in a parent folder may belong to. */
interface ConfigOwners extends Required<TrustedOwnersSync> {
  /** Whether access control lists were asked for, and could not be read. */
  areListsUnread(): boolean;
  /** Whether {@link TrustedOwnersSync.isTrustedGroup} holds for the group of this name, by its number in the files. */
  isTrustedGroupName(name: string): boolean;
}

const GROUP_WRITE = 0o020;
const OTHER_WRITE = 0o002;

/**
 * Load and validate a frontmcp.config file from the given directory.
 *
 * Resolution order:
 * 1. frontmcp.config.ts
 * 2. frontmcp.config.js
 * 3. frontmcp.config.json
 * 4. frontmcp.config.mjs
 * 5. frontmcp.config.cjs
 * 6. Derive from package.json (minimal config with 'node' target)
 */
export async function loadFrontMcpConfig(cwd: string): Promise<FrontMcpConfigParsed> {
  const raw = await loadRawConfig(cwd);
  return validateConfig(raw);
}

/**
 * Load a specific config file by absolute or cwd-relative path. Used by the
 * `--config <path>` flag and the `FRONTMCP_CONFIG` env var (issue #400).
 *
 * Unlike `loadFrontMcpConfig`, this doesn't search `CONFIG_FILENAMES` — the
 * caller already named the file, so a missing-file error is a hard failure
 * (no silent fallback to `deriveFromPackageJson`).
 */
export async function loadFrontMcpConfigFromFile(configPath: string): Promise<FrontMcpConfigParsed> {
  const absolutePath = isAbsolute(configPath) ? configPath : pathResolve(process.cwd(), configPath);
  if (!(await fileExists(absolutePath))) {
    throw new Error(`Config file not found: ${configPath}`);
  }
  const filename = basename(absolutePath);
  const raw = await loadRawFileAtPath(absolutePath, filename);
  return validateConfig(raw);
}

/**
 * Locate the nearest `frontmcp.config.*` file by walking upward from `cwd`.
 *
 * Issue #400 — monorepo nested apps no longer require `cd <repo-root>`
 * before invoking the CLI. The walk caps at 10 levels to avoid pathological
 * symlink loops. A config in a folder above `startDir` must be one that only
 * this user or root can change ({@link assertOwnConfigFile}); otherwise the walk ends with an error.
 *
 * Returns the directory containing the config (so callers can pass it to
 * `loadFrontMcpConfig(dir)`), or `undefined` if nothing was found.
 */
export async function findConfigDir(startDir: string, maxLevels = 10): Promise<string | undefined> {
  const start = pathResolve(startDir);
  let current = start;
  for (let i = 0; i <= maxLevels; i++) {
    for (const filename of CONFIG_FILENAMES) {
      const configPath = pathJoin(current, filename);
      if (await fileExists(configPath)) {
        if (current !== start) await assertOwnConfigFile(configPath, start);
        return current;
      }
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

/**
 * A config found in a parent folder runs as code, and the command goes on with the other files of that folder, so only
 * this user or root may be able to place or change them. The check covers the folder and those above it, so what is
 * loaded after it is what was checked. Windows has no POSIX owner or mode to check.
 */
async function assertOwnConfigFile(configPath: string, startDir: string): Promise<void> {
  if (process.getuid === undefined) return;
  const folder = dirname(configPath);
  const paths = [...new Set([configPath, ...foldersUpFrom(folder), ...foldersUpFrom(await realpath(folder))])];
  const owners = await ownersFor(startDir, process.getuid(), paths);
  const reason =
    (await sharedFileReason(configPath, owners)) ??
    (await sharedFolderReason(folder, owners)) ??
    sharedListReason(configPath, paths, owners);
  if (!reason) return;
  throw new Error(
    `Found ${configPath} in a parent folder of ${startDir}, but ${reason}, so it was not loaded. ` +
      `Pass --config ${configPath} to use it anyway (or name it in FRONTMCP_CONFIG), or add a frontmcp.config file to ` +
      'your project.',
  );
}

/**
 * Who may own and change a config beside root. For a user it is that user, and the group of the process when nobody else
 * is in it. A command that root runs is one of the project it runs in, so for root it is the owner of that folder, with
 * the private group of that user. That one has the name of the user in the account files where the system has other users
 * and groups than these files name. The group says who can write to one of `paths` only where no access control list
 * names somebody else; the lists are read at the first of them that such a group can write to.
 */
async function ownersFor(startDir: string, uid: number, paths: string[]): Promise<ConfigOwners> {
  const owner = uid === 0 ? (await stat(startDir)).uid : uid;
  const accounts = await readAccounts();
  const isOfOwner = (gid: number): boolean =>
    uid === 0
      ? isPrivateGroup(gid, owner, accounts, !hasOtherAccounts(accounts))
      : gid === process.getgid?.() && isPrivateGroup(gid, owner, accounts);
  let areListsUnread = false;
  const readLists = () => pathsWithoutNamedEntries(paths, () => void (areListsUnread = true));
  let ofGroupAlone: ReadonlySet<string> | undefined;
  return {
    isTrustedUser: (other) => other === owner,
    isTrustedGroup: (gid, path) => isOfOwner(gid) && (ofGroupAlone ??= readLists()).has(path),
    areListsUnread: () => areListsUnread,
    isTrustedGroupName: (name) => {
      const numbers = groupNumbers(name, accounts);
      return numbers.length > 0 && numbers.every(isOfOwner);
    },
  };
}

/** `folder` and the folders above it. */
function foldersUpFrom(folder: string): string[] {
  const parent = dirname(folder);
  return parent === folder ? [folder] : [folder, ...foldersUpFrom(parent)];
}

/** Whether somebody beside the owners can write to what is at `path`. */
function isOpen(path: string, { mode, gid }: { mode: number; gid: number }, owners: ConfigOwners): boolean {
  return (mode & OTHER_WRITE) !== 0 || ((mode & GROUP_WRITE) !== 0 && !owners.isTrustedGroup(gid, path));
}

/** Why the config file itself, not one it links to, is not the owners' or root's alone; undefined when it is. */
async function sharedFileReason(configPath: string, owners: ConfigOwners): Promise<string | undefined> {
  const file = await lstat(configPath);
  if (file.uid !== 0 && !owners.isTrustedUser(file.uid)) return `another user (uid ${file.uid}) owns it`;
  if (file.isSymbolicLink()) return 'it is a symbolic link';
  if (!file.isFile()) return 'it is not a regular file';
  return isOpen(configPath, file, owners) ? openReason('it', file.mode, owners) : undefined;
}

/** Why another user could add a file to `folder`, or replace the folder, at the path given or at its real one. */
async function sharedFolderReason(folder: string, owners: ConfigOwners): Promise<string | undefined> {
  const real = await realpath(folder);
  for (const directory of new Set([folder, real])) {
    const replaceable = findReplaceableDirectorySync(directory, owners);
    if (!replaceable) continue;
    if (replaceable.ownerUid !== undefined) {
      return `another user (uid ${replaceable.ownerUid}) owns the folder ${replaceable.directory}`;
    }
    return openReason(`the folder ${replaceable.directory}`, replaceable.mode, owners);
  }
  // The sticky bit keeps others from replacing a file of the folder, not from adding one
  const configFolder = await lstat(real);
  return isOpen(real, configFolder, owners) ? openReason(`the folder ${real}`, configFolder.mode, owners) : undefined;
}

/** Why somebody else can change one of `paths` by an access control list of macOS, which its mode does not show. */
function sharedListReason(configPath: string, paths: string[], owners: ConfigOwners): string | undefined {
  if (process.platform !== 'darwin') return undefined;
  let areListsUnread = false;
  const closed = pathsWithoutOtherWriters(paths, owners.isTrustedGroupName, () => void (areListsUnread = true));
  if (areListsUnread) {
    return `${MAC_ACL_READER} gave no clear answer on who else can write to it by an access control list`;
  }
  const open = paths.find((path) => !closed.has(path));
  if (open === undefined) return undefined;
  const what = open === configPath ? 'it' : `the folder ${open}`;
  return `an access control list lets somebody else change ${what} (ls -led shows it, chmod -N takes it away)`;
}

function openReason(what: string, mode: number, owners: ConfigOwners): string {
  const reason = `the group or others can write to ${what}`;
  // A disk without modes, such as a Windows drive in WSL, shows every one, and chmod changes none
  if ((mode & 0o7777) === 0o777) return `${reason}, as on a disk that keeps no modes`;
  if ((mode & OTHER_WRITE) === 0 && owners.areListsUnread()) {
    return (
      `${reason} (chmod go-w takes that away; the access of a private group is accepted where ${ACL_READER} of the ` +
      'package acl names nobody else, but it gave no answer)'
    );
  }
  return `${reason} (chmod go-w takes that away)`;
}

/**
 * Variant that load-errors propagate (parse failures in `frontmcp.config.ts`,
 * missing dependencies, etc.) but schema-validation errors return `undefined`.
 *
 * Used by `runBuild` to support both shapes: the new top-level
 * `frontmcpConfigSchema` (with `deployments`) and the older exec-only shape
 * (top-level `cli`, `sea`, `esbuild`) that `loadExecConfig` consumes
 * directly. A user with the old shape should still get a successful build
 * — the exec-loader picks the file up from disk by itself.
 *
 * Returns `undefined` when:
 *  - no config file is present (caller falls back to CLI flags), or
 *  - the file loads but doesn't match the new schema (legacy shape).
 *
 * Throws when:
 *  - the file exists but can't be parsed (TS syntax error, ESM/CJS mismatch
 *    that even esbuild can't recover from, etc.) — i.e., #365 silent-default
 *    regressions.
 */
export async function tryLoadFrontMcpConfig(cwd: string): Promise<FrontMcpConfigParsed | undefined> {
  let raw: unknown;
  try {
    raw = await loadRawConfig(cwd);
  } catch (err) {
    // Distinguish "no config and no package.json" from real load failures.
    // `deriveFromPackageJson` throws this exact message — treat it as "no config".
    if ((err as Error).message?.startsWith('No frontmcp.config found')) {
      return undefined;
    }
    throw err;
  }
  return parseRawOrLegacy(raw);
}

/**
 * Explicit-path counterpart of {@link tryLoadFrontMcpConfig}. Used by
 * `resolveConfig` for the `--config <path>` / `FRONTMCP_CONFIG` branch so a
 * legacy exec-only config passed via explicit path resolves the same way
 * an auto-discovered one does: `config: undefined`, no throw, callers fall
 * back to `loadExecConfig`. Real parse failures still propagate.
 */
export async function tryLoadFrontMcpConfigFromFile(configPath: string): Promise<FrontMcpConfigParsed | undefined> {
  const absolutePath = isAbsolute(configPath) ? configPath : pathResolve(process.cwd(), configPath);
  if (!(await fileExists(absolutePath))) {
    throw new Error(`Config file not found: ${configPath}`);
  }
  const filename = basename(absolutePath);
  const raw = await loadRawFileAtPath(absolutePath, filename);
  return parseRawOrLegacy(raw);
}

/**
 * Schema-validate a raw config payload, returning `undefined` when it
 * matches the legacy exec-only shape (top-level `cli` / `sea` / `esbuild`,
 * no `deployments`) and throwing on every other parse failure. Shared
 * between the cwd-search and explicit-path soft loaders so they agree on
 * what "legacy" means.
 */
function parseRawOrLegacy(raw: unknown): FrontMcpConfigParsed | undefined {
  const result = frontmcpConfigSchema.safeParse(raw);
  if (!result.success) {
    // Distinguish two failure shapes:
    //   1. Legacy exec-only config — top-level `cli` / `sea` / `esbuild`,
    //      no `deployments` key. Return undefined so `loadExecConfig` picks
    //      it up directly. Pre-v1.1 fixtures live in this branch.
    //   2. Anything else — looks like the user attempted a v1.1 config and
    //      got it wrong (typo'd `deployments`, invalid `target`, etc.).
    //      Throw so we don't silently fall back to defaults — that was the
    //      silent-corruption mode #365 was trying to eliminate.
    const obj = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : undefined;
    const isLegacyExecOnlyShape =
      !!obj && !('deployments' in obj) && ('cli' in obj || 'sea' in obj || 'esbuild' in obj);
    if (isLegacyExecOnlyShape) return undefined;
    const issues = result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid frontmcp.config:\n${issues}`);
  }
  return result.data;
}

/**
 * Load raw config without validation.
 */
async function loadRawConfig(cwd: string): Promise<unknown> {
  for (const filename of CONFIG_FILENAMES) {
    const configPath = pathJoin(cwd, filename);
    if (!(await fileExists(configPath))) continue;
    return loadRawFileAtPath(configPath, filename);
  }

  // Fallback: derive from package.json
  return deriveFromPackageJson(cwd);
}

/**
 * Load a single config file by absolute path (no search). Shared by
 * `loadRawConfig` (search-then-load) and `loadFrontMcpConfigFromFile`
 * (explicit-path).
 */
async function loadRawFileAtPath(configPath: string, filename: string): Promise<unknown> {
  if (filename.endsWith('.json')) {
    const content = await readFile(configPath);
    return JSON.parse(content);
  }

  if (filename.endsWith('.ts')) {
    const cwd = dirname(configPath);
    // #365 — Loading `.ts` under `"type": "commonjs"` (the default) is a
    // minefield across Node versions:
    //   - Node 20: `require()` throws on TS syntax, `await import()` errors
    //     with "Make sure to set type: module".
    //   - Node 22+: `require(esm)` may succeed but return partial data, OR
    //     emit a warning on `await import()` even when the load succeeds.
    //   - Node 24: type-stripping may swallow `import { x } from ...`
    //     statements, returning `{}` instead of the user's exports — the
    //     1.1.2-beta.1 silent-defaults regression.
    // Round 3: under CJS, ALWAYS transpile via esbuild. It's the only path
    // that produces a deterministic, fully-typed result. ESM projects can
    // still use Node's runtime loaders since they're well-behaved there.
    const isCjsProject = await isCommonJsProject(cwd);
    if (isCjsProject) {
      try {
        return await loadTsConfigViaEsbuild(configPath);
      } catch (esbuildErr) {
        throw new Error(
          `Failed to load ${filename} via esbuild.\n` +
            `  ${(esbuildErr as Error).message}\n` +
            `Hint: ensure the file exports a default config (e.g., ` +
            `\`export default defineConfig({...})\`) and that all imports resolve.`,
          { cause: esbuildErr },
        );
      }
    }
    // ESM project ("type": "module"): try Node's loaders first (faster,
    // no transpile cost), fall back to esbuild on failure.
    let requireErr: Error | undefined;
    try {
      const mod = require(configPath);
      return mod.default ?? mod;
    } catch (e) {
      requireErr = e as Error;
    }
    try {
      // pathToFileURL — Windows absolute paths (e.g. `C:\…\frontmcp.config.ts`)
      // are not valid ESM specifiers; Node requires a `file://` URL.
      const mod = await import(pathToFileURL(configPath).href);
      return mod.default ?? mod;
    } catch {
      // Fall through to esbuild.
    }
    try {
      return await loadTsConfigViaEsbuild(configPath);
    } catch (esbuildErr) {
      throw new Error(
        `Failed to load ${filename}.\n` +
          `  require() error: ${requireErr?.message ?? '(skipped)'}\n` +
          `  esbuild error:   ${(esbuildErr as Error).message}\n` +
          `Hint: ensure the file exports a default config (e.g., ` +
          `\`export default defineConfig({...})\`) and that all imports resolve.`,
        { cause: esbuildErr },
      );
    }
  }

  // JS/MJS/CJS
  if (filename.endsWith('.mjs')) {
    const mod = await import(pathToFileURL(configPath).href);
    return mod.default ?? mod;
  }

  const mod = require(configPath);
  return mod.default ?? mod;
}

/**
 * Read the host project's `package.json.type` to decide whether `await import()`
 * of a `.ts` file is worth attempting. Returns true when the project is
 * declared `"type": "commonjs"` or omits the field entirely (Node's default).
 *
 * Read errors (no package.json, malformed JSON) are treated as "CJS" — that's
 * the safer default for the loader because it routes us through esbuild
 * transpilation rather than relying on Node's experimental TS handling.
 *
 * Routed through `@frontmcp/utils` per repo convention so this module
 * doesn't reach into `node:fs` for an ad-hoc package.json read.
 */
async function isCommonJsProject(cwd: string): Promise<boolean> {
  try {
    const pkgPath = pathJoin(cwd, 'package.json');
    const contents = await readFile(pkgPath);
    const pkg = JSON.parse(contents) as { type?: string };
    return pkg.type !== 'module';
  } catch {
    return true;
  }
}

/**
 * Transpile a TypeScript config file with esbuild (CJS target) and eval the
 * result via Module-via-vm. Used as a last-resort path when neither `require()`
 * (no ts-node hook) nor `await import()` (project is `"type": "commonjs"`)
 * can load the file directly.
 *
 * Uses `esbuild.build({ bundle: true, packages: 'external' })` rather than
 * `transformSync` so a config that imports a sibling helper TS file
 * (`import { foo } from './helpers'`) gets the helper inlined into the
 * compiled output. Without bundling, the resulting CJS would emit
 * `require('./helpers')` which Node can't resolve under `"type": "commonjs"`.
 *
 * `packages: 'external'` keeps node_modules dependencies as runtime
 * `require()` calls so `import { defineConfig } from 'frontmcp'` still
 * resolves against the project's installed copy of the SDK.
 */
async function loadTsConfigViaEsbuild(configPath: string): Promise<unknown> {
  const esbuild = require('esbuild') as typeof import('esbuild');
  const built = await esbuild.build({
    entryPoints: [configPath],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'es2022',
    packages: 'external',
    sourcemap: 'inline',
    logLevel: 'silent',
  });
  if (!built.outputFiles || built.outputFiles.length === 0) {
    throw new Error('esbuild produced no output for ' + configPath);
  }
  const code = built.outputFiles[0].text;

  const Module = require('module') as typeof import('module');
  const m = new Module(configPath, module);
  // Make the loaded module's `require` resolve relative to the config dir
  // so user `import { defineConfig } from 'frontmcp'` keeps working.
  m.filename = configPath;
  m.paths = (Module as unknown as { _nodeModulePaths(p: string): string[] })._nodeModulePaths(dirname(configPath));

  (m as any)._compile(code, configPath);

  const exported = (m as any).exports as { default?: unknown };
  return exported?.default ?? exported;
}

/**
 * Derive minimal config from package.json.
 */
async function deriveFromPackageJson(cwd: string): Promise<FrontMcpConfig> {
  const pkgPath = pathJoin(cwd, 'package.json');
  if (!(await fileExists(pkgPath))) {
    throw new Error(
      'No frontmcp.config found and no package.json. Create a frontmcp.config.ts to configure build targets.',
    );
  }

  const pkg = JSON.parse(await readFile(pkgPath));
  return {
    name: pkg.name?.replace(/^@[^/]+\//, '') || basename(cwd),
    version: pkg.version || '1.0.0',
    entry: pkg.main,
    deployments: [{ target: 'node' }],
  };
}

/**
 * Validate raw config against the Zod schema.
 */
export function validateConfig(raw: unknown): FrontMcpConfigParsed {
  const result = frontmcpConfigSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid frontmcp.config:\n${issues}`);
  }
  return result.data;
}

/**
 * Find a deployment target by type.
 */
export function findDeployment(config: FrontMcpConfigParsed, target: string): DeploymentTarget | undefined {
  return config.deployments.find((d) => d.target === target);
}

/**
 * Get all deployment target types from the config.
 */
export function getDeploymentTargets(config: FrontMcpConfigParsed): string[] {
  return config.deployments.map((d) => d.target);
}
