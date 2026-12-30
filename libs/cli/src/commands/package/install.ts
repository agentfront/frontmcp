/**
 * runInstall() orchestrator — installs an MCP app from npm, local, or git source.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { copyFile, ensureDir, fileExists, readFile, readJSON, realpath, stat, writeFileAtomic } from '@frontmcp/utils';

import { CONFIG_FILENAMES } from '../../config/frontmcp-config.loader';
import { type ParsedArgs } from '../../core/args';
import { c } from '../../core/colors';
import { clack } from '../../shared/prompts';
import { packageManagerCommand, runTool } from '../../shared/tool-command';
import { assertValidPluginName, isPluginContainedPath } from '../build/exec/cli-runtime/plugin-emitter';
import { type ExecManifest } from '../build/exec/manifest';
import { SERVER_MANIFEST_FILE } from '../build/server-manifest';
import { appDir, ensurePmDirs } from '../pm/paths';
import {
  buildDeclinedMessage,
  buildRequest,
  confirmPackageCode,
  localPackagesNeededMessage,
  localPackagesRequest,
} from './confirm-package-code';
import { readInstallManifest } from './install-manifest';
import { runQuestionnaire, writeEnvFile } from './questionnaire';
import { registerApp } from './registry';
import {
  DECLARED_NATIVE_ADDONS,
  resolveRuntimePackageSpecs,
  type ResolvedRuntimePackages,
  type RuntimePackageSource,
  type RuntimePackageSpecs,
} from './runtime-packages';
import { fetchFromGit } from './sources/git';
import { fetchFromLocal } from './sources/local';
import { fetchFromNpm } from './sources/npm';
import { parseInstallSource, sshRemoteOf, type InstallSource } from './types';

export async function runInstall(opts: ParsedArgs): Promise<void> {
  const sourceStr = opts._[1];
  if (!sourceStr) {
    throw new Error('Missing install source. Usage: frontmcp install <npm-package|./local-path|github:user/repo>');
  }

  const source = parseInstallSource(sourceStr);
  console.log(`${c('cyan', '[install]')} source: ${source.type} → ${source.ref}`);
  if (source.refusedByNextMajor) noticeNextMajor(sourceStr, source);

  // Create temp directory
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-install-'));

  try {
    // 1. Fetch to temp directory
    console.log(`${c('cyan', '[install]')} fetching...`);
    let packageDir: string;

    switch (source.type) {
      case 'npm':
        packageDir = await fetchFromNpm(source.ref, tmpDir, opts.registry);
        break;
      case 'local':
        packageDir = await fetchFromLocal(source.ref, tmpDir);
        break;
      case 'git':
        packageDir = await fetchFromGit(source.ref, tmpDir);
        break;
      case 'esm':
        throw new Error(
          'ESM sources cannot be installed via "frontmcp install". ' +
            'Use loadFrom() in your FrontMcp config to load ESM packages at runtime.',
        );
    }

    // 2. Look for manifest
    let manifest = findManifest(packageDir);

    // 3. If no manifest, check for frontmcp.config.js and build
    // Building runs the package's install scripts, so it also confirms its local runtime packages.
    let packageCodeConfirmed = false;
    if (!manifest) {
      const hasConfig = CONFIG_FILENAMES.some((f) => fs.existsSync(path.join(packageDir, f)));

      if (hasConfig) {
        packageCodeConfirmed = await confirmPackageCode(buildRequest(source.ref), opts);
        if (!packageCodeConfirmed) throw new Error(buildDeclinedMessage(source.ref));
        console.log(`${c('cyan', '[install]')} no manifest found, building from config...`);
        if (
          fs.existsSync(path.join(packageDir, 'package.json')) &&
          !fs.existsSync(path.join(packageDir, 'node_modules'))
        ) {
          console.log(`${c('cyan', '[install]')} installing project dependencies...`);
          await runTool(packageManagerCommand('npm', ['install', '--silent']), { cwd: packageDir });
        }
        await runTool(packageManagerCommand('npx', ['frontmcp', 'build', '--target', 'node']), {
          cwd: packageDir,
        });
        manifest = findManifest(packageDir);
      }
    }

    if (!manifest) {
      throw new Error(
        'Could not find or generate a manifest. Ensure the package has a ' +
          'frontmcp.config.{ts,js,json,mjs,cjs} or was built with "frontmcp build --target node".',
      );
    }

    const { data: manifestData, dir: manifestDir } = manifest;

    assertValidPluginName(manifestData.name, 'frontmcp install');

    // 4. Install to ~/.frontmcp/apps/{name}/
    const installDir = appDir(manifestData.name);

    if (!isPluginContainedPath(installDir, manifestData.bundle)) {
      throw new Error(
        `Invalid manifest bundle "${String(manifestData.bundle)}": must be a relative path inside the app directory.`,
      );
    }
    assertNotNpmProjectFile(manifestData.bundle, 'bundle');
    assertNotNpmProjectFile(manifestData.name, 'name');
    assertNotGitCommand(manifestData.bundle, 'bundle');
    assertNotGitCommand(manifestData.name, 'name');
    assertNotDotFile(manifestData.bundle);
    assertNoOtherNpmFiles(installDir);
    noticeNpmConfig(installDir);
    if (!(await resolveContainedFile(manifestDir, manifestData.bundle))) {
      console.warn(
        `${c('yellow', '[install]')} the package has no file "${manifestData.bundle}", the bundle its manifest names, so ` +
          '"frontmcp start" cannot run the app unless its own runner needs no bundle. Build the package again with ' +
          '"frontmcp build --target node". The next major version refuses such a package.',
      );
    }

    const addons = await selectNativeAddons(manifestData.dependencies.nativeAddons, opts);
    const runtime = await resolveConfirmedRuntimePackages(
      packageDir,
      manifestData,
      { type: source.type, localRoot: source.type === 'local' ? path.resolve(source.ref) : undefined },
      packageCodeConfirmed,
      addons.skipped,
      opts,
    );
    for (const name of runtime.defaultedRanges) {
      console.warn(
        `${c('yellow', '[install]')} the range package.json declares for ${name} is not a registry version range ` +
          'or tag; installing it with the default range.',
      );
    }
    // Runtime packages are externalized from the bundle; the final lists hold no declined addon.
    const packages = finalInstallPackages(runtime, addons);

    ensurePmDirs();
    fs.mkdirSync(installDir, { recursive: true });

    console.log(`${c('cyan', '[install]')} installing "${manifestData.name}" to ${installDir}`);

    // 5. Install runtime packages and native addons, before the package's files are in the directory npm runs in
    console.log(`${c('cyan', '[install]')} installing runtime dependencies...`);
    if (!fs.existsSync(path.join(installDir, 'package.json'))) {
      await runTool(packageManagerCommand('npm', ['init', '-y', '--silent']), { cwd: installDir });
    }
    // An earlier install may have saved an addon declined now; npm would install it again from package.json.
    await installWithoutSavedDependencies(installDir, addons.skipped.map(addonName), async (signal) => {
      // A file: spec points into tmpDir, which is deleted below: --install-links installs a copy, not a symlink.
      const installArgs = ['install', '--save', '--install-links', '--silent', '--', ...packages.required];
      await runTool(packageManagerCommand('npm', installArgs), { cwd: installDir, signal });
    });
    await installOptionalPackages(packages.optional, installDir);
    await reportDeclinedAddons(installDir, addons.skipped);

    // Copy bundle + manifest + runner
    await copyIfExists(manifestDir, installDir, manifestData.bundle);
    await copyIfExists(manifestDir, installDir, `${manifestData.name}.manifest.json`);
    await copyIfExists(manifestDir, installDir, manifestData.name);

    // Make runner executable
    const runnerPath = path.join(installDir, manifestData.name);
    if (fs.existsSync(runnerPath)) {
      fs.chmodSync(runnerPath, 0o755);
    }

    // 6. Set up SQLite data dir if needed
    if (manifestData.storage.type === 'sqlite') {
      const dataDir = path.join(os.homedir(), '.frontmcp', 'data', manifestData.name);
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    }

    // 7. Run setup questionnaire
    if (manifestData.setup?.steps && manifestData.setup.steps.length > 0) {
      console.log(`\n${c('bold', 'Setup Configuration')}`);
      const result = await runQuestionnaire(manifestData.setup.steps, {
        silent: opts.yes,
      });
      writeEnvFile(installDir, result.envContent);
      console.log(`${c('green', '[install]')} configuration saved to .env`);
    }

    // 8. Register in registry. CLI builds omit the network section (they don't
    // bind a port), so fall back to undefined when --port wasn't passed.
    // Use `??` (not `||`) so an explicit `--port 0` overrides the manifest.
    const port = opts.port ?? manifestData.network?.defaultPort;
    registerApp(manifestData.name, {
      version: manifestData.version,
      installDir,
      installedAt: new Date().toISOString(),
      runner: path.join(installDir, manifestData.name),
      bundle: path.join(installDir, manifestData.bundle),
      storage: manifestData.storage.type,
      port,
      source: { type: source.type, ref: source.ref },
    });

    console.log(`\n${c('green', `Installed "${manifestData.name}" successfully.`)}`);
    console.log(`\n${c('bold', 'Start with:')}`);
    console.log(`  frontmcp start ${manifestData.name}`);
    console.log(`\n${c('bold', 'Reconfigure:')}`);
    console.log(`  frontmcp configure ${manifestData.name}`);
  } finally {
    // Clean up temp directory
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
}

/** Says how a source is fetched that the next major version refuses in the form it was given. */
function noticeNextMajor(given: string, source: InstallSource): void {
  let fetched = 'npm fetches it without running its scripts. The next major version refuses it.';
  if (source.type === 'git') {
    const ssh = sshRemoteOf(source.ref);
    fetched = ssh
      ? `it is cloned as ${source.ref}, over https; for SSH use ${ssh}. Use one of these forms: `
      : `it is cloned as ${source.ref}. Use that form: `;
    fetched += 'the next major version refuses the one given.';
  }
  console.warn(
    `${c('yellow', '[install]')} "${given}" is not a package name, a tarball, github:owner/repo or a git URL; ${fetched}`,
  );
}

/** Runtime packages: local-folder ones only once confirmed; declined, optional ones get the default range. */
async function resolveConfirmedRuntimePackages(
  packageDir: string,
  manifest: ExecManifest,
  source: RuntimePackageSource,
  packageCodeConfirmed: boolean,
  skippedAddons: string[],
  opts: ParsedArgs,
): Promise<ResolvedRuntimePackages> {
  const nativeAddons = manifest.dependencies.nativeAddons;
  const runtime = resolveRuntimePackageSpecs(packageDir, nativeAddons, source);
  // A skipped native addon is never installed, so it needs no confirmation as a local package.
  const skipped = new Set(skippedAddons.map(addonName));
  const local = runtime.localPackages.filter((name) => !skipped.has(name));
  if (local.length === 0 || packageCodeConfirmed) return runtime;
  if (await confirmPackageCode(localPackagesRequest(manifest.name, local), opts)) return runtime;
  const needed = local.filter((name) => runtime.required.some((spec) => addonName(spec) === name));
  if (needed.length > 0) throw new Error(localPackagesNeededMessage(needed));
  return resolveRuntimePackageSpecs(packageDir, nativeAddons, { ...source, replaceFileTargets: true });
}

/** Like npm's `optionalDependencies`: each is saved as optional, and one that fails to install is skipped. */
async function installOptionalPackages(specs: string[], installDir: string): Promise<void> {
  for (const spec of specs) {
    try {
      const installArgs = ['install', '--save-optional', '--install-links', '--silent', '--', spec];
      await runTool(packageManagerCommand('npm', installArgs), { cwd: installDir });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`${c('yellow', '[install]')} skipped optional dependency ${spec}: ${reason}`);
    }
  }
}

/** Files npm reads in its project directory that neither npm nor an install writes in the app directory. */
const OTHER_NPM_FILES = ['npm-shrinkwrap.json', 'yarn.lock', '.npm-extension.cjs', '.npm-extension.mjs'];

/** The files npm reads in its project directory; the app copies none of them. */
const NPM_PROJECT_FILES = new Set([
  'package.json',
  'package-lock.json',
  ...OTHER_NPM_FILES,
  '.npmrc',
  'binding.gyp',
  'node_modules',
]);

/** Characters some file systems pass over in a file name, such as a zero-width space. */
const IGNORED_IN_NAMES = /\p{Default_Ignorable_Code_Point}/gu;

/** A short name Windows gives a file next to its own, such as `PACKAG~1.JSO`. */
const WINDOWS_SHORT_NAME = /^[^.]{0,6}~\d+(?:\.[^.]{0,3})?$/;

/**
 * A part of a path as the file systems of macOS and Windows can match it: letter case, forms of a letter (`ſ` is an
 * `s`), characters without a width, a `:` stream and trailing dots or spaces ignored.
 */
function nameOnDisk(part: string): string {
  let name = part.split(':')[0].normalize('NFKC').replace(IGNORED_IN_NAMES, '').toLowerCase();
  while (name.endsWith('.') || name.endsWith(' ')) name = name.slice(0, -1);
  return name;
}

/** The parts of the path `file`, as a file system can match them. */
function partsOnDisk(file: string): string[] {
  return path.normalize(file).split(path.sep).filter(Boolean).map(nameOnDisk);
}

/** Throws when the manifest's `bundle` or `name`, a path the install copies into the app directory, is one of them. */
function assertNotNpmProjectFile(file: string, field: 'bundle' | 'name'): void {
  const [entry] = partsOnDisk(file);
  if (NPM_PROJECT_FILES.has(entry) || WINDOWS_SHORT_NAME.test(entry)) {
    throw new Error(
      `Invalid manifest ${field} "${file}": must not be ${[...NPM_PROJECT_FILES].join(', ')}, the short name Windows ` +
        'gives one of them, or a path inside them.',
    );
  }
}

/** Throws when a file in the app directory itself is named `git`, or `git` with an extension. */
function assertNotGitCommand(file: string, field: 'bundle' | 'name'): void {
  const parts = partsOnDisk(file);
  // The runner of an app named `git` has no extension, and Windows runs no such file.
  if (parts.length === 1 && (/^git\.[^.]+$/.test(parts[0]) || (field === 'bundle' && parts[0] === 'git'))) {
    throw new Error(`Invalid manifest ${field} "${file}": must not be a file named git in the app directory.`);
  }
}

/**
 * Throws when the bundle is a file in the app directory itself that starts with a dot, or when its path starts with a
 * name that starts with `.npm` or `.git`: the settings of npm, and of the git npm can start. npm reads neither other
 * folders that start with a dot nor names further down.
 */
function assertNotDotFile(bundle: string): void {
  const parts = partsOnDisk(bundle);
  if (/^\.(?:npm|git)/.test(parts[0]) || (parts.length === 1 && parts[0].startsWith('.'))) {
    throw new Error(
      `Invalid manifest bundle "${bundle}": must not be a file in the app directory that starts with a dot, or a ` +
        'path that starts with .npm or .git.',
    );
  }
}

/** Throws when `installDir`, where npm runs, has a file npm would read that no install writes there. */
function assertNoOtherNpmFiles(installDir: string): void {
  const file = OTHER_NPM_FILES.map((name) => path.join(installDir, name)).find((candidate) => fs.existsSync(candidate));
  if (file) {
    throw new Error(`${file} is a file npm reads, and no install writes it. Remove it and run the install again.`);
  }
}

/** Says so when `installDir` has an `.npmrc`: npm takes the registry and other settings from it. */
function noticeNpmConfig(installDir: string): void {
  const file = path.join(installDir, '.npmrc');
  if (fs.existsSync(file)) {
    console.warn(
      `${c('yellow', '[install]')} npm reads its settings, such as the registry, from ${file}. ` +
        'Remove it if you did not add it.',
    );
  }
}

export interface NativeAddonSelection {
  install: string[];
  skipped: string[];
}

function addonName(spec: string): string {
  const at = spec.indexOf('@', 1);
  return at > 0 ? spec.slice(0, at) : spec;
}

function isDeclaredNativeAddon(spec: string): boolean {
  return (DECLARED_NATIVE_ADDONS as readonly string[]).includes(addonName(spec));
}

/**
 * The packages npm installs: the runtime packages and the confirmed addons, in `required`, and the runtime packages the
 * project lists in `optionalDependencies`, in `optional`. A declined addon is in neither list: an optional one is left
 * out, and when the app needs it (it is in `required`), the install stops before anything is written.
 */
export function finalInstallPackages(runtime: RuntimePackageSpecs, addons: NativeAddonSelection): RuntimePackageSpecs {
  const declined = new Set(addons.skipped.map(addonName));
  const needed = [...new Set(runtime.required.map(addonName).filter((name) => declined.has(name)))];
  if (needed.length > 0) {
    const list = needed.join(', ');
    throw new Error(
      `The app needs ${list} at runtime, and its manifest lists ${list} among the native addons that were not ` +
        'confirmed. Nothing was installed. To install the app, confirm its native addons: answer yes at the prompt, ' +
        'or pass --yes.',
    );
  }
  return {
    required: [...runtime.required, ...addons.install],
    optional: runtime.optional.filter((spec) => !declined.has(addonName(spec))),
  };
}

interface LockfilePackage {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

/** The package a lockfile key such as `node_modules/a/node_modules/@scope/b` names: `@scope/b`. */
function lockfileKeyName(key: string): string {
  return key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
}

/**
 * Whether the package at a lockfile key is on disk. npm keeps the entry of a package it skipped, such as an optional
 * dependency restricted to another OS, so an entry alone does not mean it was installed.
 */
async function isOnDisk(installDir: string, lockfileKey: string): Promise<boolean> {
  return fileExists(path.join(installDir, ...lockfileKey.split('/'), 'package.json'));
}

/**
 * The declined addons npm installed anyway, each with the packages that depend on it: an addon another package depends
 * on is installed with it. An addon counts as installed only when its `package.json` is on disk, at the top of
 * `node_modules` or at a path the lockfile gives; the lockfile npm writes (`package-lock.json`, else
 * `node_modules/.package-lock.json`) names the dependents. Without one, an addon in `node_modules` is reported with no
 * dependents.
 */
export async function findInstalledDeclinedAddons(installDir: string, names: string[]): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>();
  if (names.length === 0) return found;
  const lock =
    (await readJSON<{ packages?: Record<string, LockfilePackage> }>(path.join(installDir, 'package-lock.json'))) ??
    (await readJSON<{ packages?: Record<string, LockfilePackage> }>(
      path.join(installDir, 'node_modules', '.package-lock.json'),
    ));
  const entries = Object.entries(lock?.packages ?? {}).filter(([key]) => key.includes('node_modules/'));
  for (const name of names) {
    let installed = await fileExists(path.join(installDir, 'node_modules', name, 'package.json'));
    for (const [key] of entries) {
      if (installed) break;
      if (lockfileKeyName(key) === name) installed = await isOnDisk(installDir, key);
    }
    if (!installed) continue;
    const dependents = entries
      .filter(([, entry]) =>
        [entry.dependencies, entry.optionalDependencies, entry.peerDependencies].some(
          (deps) => deps !== undefined && Object.prototype.hasOwnProperty.call(deps, name),
        ),
      )
      .map(([key]) => lockfileKeyName(key));
    found.set(name, [...new Set(dependents)].sort());
  }
  return found;
}

/**
 * Says which declined addons were skipped, with the command that adds them, and which ones npm installed anyway as a
 * dependency of another package. Those stay installed: removing them would break the package that needs them.
 */
async function reportDeclinedAddons(installDir: string, declined: string[]): Promise<void> {
  const installed = await findInstalledDeclinedAddons(installDir, [...new Set(declined.map(addonName))]);
  const skipped = declined.filter((spec) => !installed.has(addonName(spec)));
  if (skipped.length > 0) {
    console.log(
      `${c('yellow', '[install]')} skipped native addons ${skipped.join(', ')}; to add them: ` +
        `cd "${installDir}" && npm install -- ${skipped.map((spec) => `"${spec}"`).join(' ')}`,
    );
  }
  for (const [name, dependents] of installed) {
    const by = dependents.length > 0 ? dependents.join(', ') : 'another package';
    console.log(
      `${c('yellow', '[install]')} native addon ${name} was not confirmed, and was installed as a dependency of ` +
        `${by}; it stays installed, since ${by} needs it.`,
    );
  }
}

/** The signals that end the install: the saved `package.json` is put back before the process ends. */
const RESTORE_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/** `content`, a `package.json`, without `names` in its dependencies; `undefined` when it lists none of them. */
function withoutDependencies(content: string, names: string[]): string | undefined {
  const pkg = JSON.parse(content) as Record<string, unknown>;
  let changed = false;
  for (const field of ['dependencies', 'optionalDependencies'] as const) {
    const deps = pkg[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const name of names) {
      if (Object.prototype.hasOwnProperty.call(deps, name)) {
        delete (deps as Record<string, unknown>)[name];
        changed = true;
      }
    }
  }
  return changed ? `${JSON.stringify(pkg, null, 2)}\n` : undefined;
}

/**
 * Runs `install` with `names` removed from the dependencies saved in `installDir/package.json`, so `npm install`
 * removes them too. When `install` fails, or the process gets SIGINT, SIGTERM or SIGHUP while it runs, the file is put
 * back as it was; after a signal, the process then ends with that signal.
 *
 * A signal is forwarded to `install` through the `AbortSignal` it gets, and the file is put back only once `install`
 * has settled: npm, still running, would otherwise write its own `package.json` over the restored one. The edit made
 * before `install` starts is likewise finished first.
 */
export async function installWithoutSavedDependencies(
  installDir: string,
  names: string[],
  install: (signal?: AbortSignal) => Promise<void>,
): Promise<void> {
  const file = path.join(installDir, 'package.json');
  const saved = names.length > 0 && (await fileExists(file)) ? await readFile(file) : undefined;
  const edited = saved === undefined ? undefined : withoutDependencies(saved, names);
  if (saved === undefined || edited === undefined) return install();

  const stop = new AbortController();
  let received: NodeJS.Signals | undefined;
  // Listening keeps the signal from ending the process before the file is put back.
  const onSignal = (signal: NodeJS.Signals): void => {
    received ??= signal;
    stop.abort(signal);
  };
  const stopListening = (): void => {
    for (const signal of RESTORE_SIGNALS) process.off(signal, onSignal);
  };
  for (const signal of RESTORE_SIGNALS) process.on(signal, onSignal);

  let failure: { error: unknown } | undefined;
  try {
    await writeFileAtomic(file, edited);
    if (received !== undefined) throw new Error(`Install stopped by ${received}.`);
    await install(stop.signal);
  } catch (error) {
    failure = { error };
  }

  try {
    if (failure === undefined && received === undefined) return;
    try {
      await writeFileAtomic(file, saved);
    } catch (err) {
      if (received === undefined) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`${c('red', '[install]')} could not put back ${file}: ${reason}`);
    }
  } finally {
    stopListening();
  }
  // Without a listener, the signal sent again ends the process as it would have.
  if (received !== undefined) process.kill(process.pid, received);
  if (failure !== undefined) throw failure.error;
}

/** The manifest's native addons to install: those FrontMCP loads itself, and the others once confirmed. */
export async function selectNativeAddons(addons: string[], opts: ParsedArgs): Promise<NativeAddonSelection> {
  const toConfirm = addons.filter((spec) => !isDeclaredNativeAddon(spec));
  if (toConfirm.length === 0 || opts.yes) return { install: addons, skipped: [] };
  const declined = { install: addons.filter(isDeclaredNativeAddon), skipped: toConfirm };
  const list = toConfirm.join(', ');

  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    if (opts.confirmAddons) return declined;
    console.warn(
      `${c('yellow', '[install]')} installing native addons ${list} from the app manifest, which run their install ` +
        'scripts. Pass --yes to confirm them; with --confirm-addons, the default in the next major version, ' +
        'they are skipped unless --yes is passed.',
    );
    return { install: addons, skipped: [] };
  }

  const p = await clack();
  const confirmed = await p.confirm({
    message: `The app lists native addons ${list}. Install them from npm and run their install scripts?`,
    initialValue: false,
  });
  if (p.isCancel(confirmed)) throw new Error('Install cancelled.');
  return confirmed ? { install: addons, skipped: [] } : declined;
}

function readManifestIn(dir: string): { data: ExecManifest; dir: string } | null {
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const manifestFiles = files.filter((f: string) => f.endsWith('.manifest.json'));
  const manifestFile = manifestFiles.find((f) => f !== SERVER_MANIFEST_FILE);
  if (manifestFiles.includes(SERVER_MANIFEST_FILE)) {
    const own = readFrontmcpManifest(path.join(dir, SERVER_MANIFEST_FILE), manifestFile === undefined);
    if (own) return { data: own, dir };
  }
  return manifestFile ? { data: readInstallManifest(path.join(dir, manifestFile)), dir } : null;
}

/**
 * The install manifest in `frontmcp.manifest.json`, where an app named `frontmcp` has its own and `frontmcp build`
 * describes the server of any app. Next to another manifest it is read only when it is that app's and valid.
 */
function readFrontmcpManifest(file: string, isOnly: boolean): ExecManifest | undefined {
  try {
    const manifest = readInstallManifest(file);
    if (isOnly || manifest.name === 'frontmcp') return manifest;
  } catch (err) {
    if (isOnly && !isServerManifest(file)) throw err;
  }
  return undefined;
}

/** Whether `file` is the description of a server that `frontmcp build` writes. */
function isServerManifest(file: string): boolean {
  try {
    return (JSON.parse(fs.readFileSync(file, 'utf-8')) as { manifestVersion?: unknown }).manifestVersion !== undefined;
  } catch {
    return false;
  }
}

/**
 * Find `<name>.manifest.json` in `dir`, `dir/dist`, or a per-target subdirectory of
 * `dir/dist` (`frontmcp build` writes to `dist/node`, `dist/cli`, ...).
 *
 * `frontmcp start` runs the installed bundle as a server, which is what the `node`
 * target builds — so `dist/node` wins over the other targets. Directory order used
 * to decide, and `dist/cli` (no port in its manifest) sorted first (#679).
 */
export function findManifest(dir: string): { data: ExecManifest; dir: string } | null {
  if (!fs.existsSync(dir)) return null;

  const direct = readManifestIn(dir);
  if (direct) return direct;

  const distDir = path.join(dir, 'dist');
  if (!fs.existsSync(distDir)) return null;

  const inDist = readManifestIn(distDir);
  if (inDist) return inDist;

  const targetDirs = fs
    .readdirSync(distDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => (a === 'node' ? -1 : b === 'node' ? 1 : a.localeCompare(b)));
  for (const name of targetDirs) {
    const nested = readManifestIn(path.join(distDir, name));
    if (nested) return nested;
  }
  return null;
}

/**
 * Resolve `filename` inside `baseDir`, returning the real path only when it is a regular file
 * that stays within the directory. Both operands are resolved, so a symlink in the fetched
 * package cannot make the copy read a file elsewhere on the host, and a device or fifo cannot
 * make it read forever.
 */
async function resolveContainedFile(baseDir: string, filename: string): Promise<string | null> {
  try {
    const base = await realpath(baseDir);
    const resolved = await realpath(path.join(base, filename));

    if (!isPluginContainedPath(base, path.relative(base, resolved))) return null;

    return (await stat(resolved)).isFile() ? resolved : null;
  } catch {
    return null;
  }
}

async function copyIfExists(fromDir: string, toDir: string, filename: string): Promise<void> {
  if (!isPluginContainedPath(toDir, filename)) return;

  const src = await resolveContainedFile(fromDir, filename);
  if (!src) return;

  const dest = path.join(toDir, filename);
  await ensureDir(path.dirname(dest));
  await copyFile(src, dest);
}
