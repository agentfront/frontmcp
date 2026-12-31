// file: libs/cli/src/shared/tsc.ts
// Spawn the TypeScript compiler without dropping the project's module resolver.

import { existsSync } from 'fs';
import * as path from 'path';

import { rm, runCmd, writeJSON } from '@frontmcp/utils';

import { outputArgs } from './output-args';
import { packageManagerCommand, runTool, type PackageManagerBinary } from './tool-command';

export type DetectedPackageManager = 'npm' | 'yarn' | 'pnpm' | 'bun';

/** Lockfile → package manager, in detection order. First match wins. */
const LOCKFILE_TO_PACKAGE_MANAGER: ReadonlyArray<readonly [string, DetectedPackageManager]> = [
  ['bun.lockb', 'bun'],
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'],
];

/** Yarn Plug'n'Play ships its resolver as a committed `.pnp.cjs` at the project root. */
const PNP_RUNTIME_FILES = ['.pnp.cjs', '.pnp.js'];

/**
 * Detect the package manager a project uses from its lockfile, falling back
 * to npm when none is present.
 */
export function detectPackageManager(cwd: string): DetectedPackageManager {
  for (const [lockfile, manager] of LOCKFILE_TO_PACKAGE_MANAGER) {
    if (existsSync(path.join(cwd, lockfile))) return manager;
  }
  return 'npm';
}

/** Whether the project resolves modules through Yarn Plug'n'Play. */
export function isYarnPnpProject(cwd: string): boolean {
  return PNP_RUNTIME_FILES.some((file) => existsSync(path.join(cwd, file)));
}

/**
 * Locate the `tsc` entry script inside the project's own `typescript` install.
 *
 * Resolution goes through `typescript/package.json` rather than
 * `typescript/bin/tsc` because the latter is not listed in the package's
 * `exports` map, so resolving it directly fails with
 * `ERR_PACKAGE_PATH_NOT_EXPORTED` on modern Node.
 */
export function resolveProjectTsc(cwd: string): string | undefined {
  try {
    const manifest = require.resolve('typescript/package.json', { paths: [cwd] });
    const tscBin = path.join(path.dirname(manifest), 'bin', 'tsc');
    return existsSync(tscBin) ? tscBin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Command + args that invoke `tsc` through a package manager, so the child
 * process inherits whatever resolver that manager installs (Yarn PnP included).
 *
 * The npm and bun forms name the package explicitly. Both fetch a missing
 * binary from the registry, and `tsc` there is a long-deprecated package that is
 * NOT the TypeScript compiler — a bare `npx -y tsc` would download and run it.
 * `--package typescript` pins the fetch to the real compiler. Yarn and pnpm need
 * no such guard: they resolve `tsc` from the project's own dependencies and fail
 * rather than fetching.
 */
export function packageManagerTscCommand(
  manager: DetectedPackageManager,
  args: string[],
): { command: PackageManagerBinary; args: string[] } {
  switch (manager) {
    case 'yarn':
      return { command: 'yarn', args: ['tsc', ...args] };
    case 'pnpm':
      return { command: 'pnpm', args: ['exec', 'tsc', ...args] };
    case 'bun':
      return { command: 'bun', args: ['x', '--package', 'typescript', 'tsc', ...args] };
    default:
      return { command: 'npx', args: ['-y', '--package', 'typescript', 'tsc', ...args] };
  }
}

/**
 * Run the TypeScript compiler for a project.
 *
 * Issue #534: the build used to shell out to `npx tsc`. `npx` starts a fresh
 * Node process that never loads `.pnp.cjs`, so under Yarn Plug'n'Play — the
 * default for Yarn 4, and what `frontmcp create` scaffolds — nothing in
 * `compilerOptions.types` resolves and every build dies with a wall of TS2688
 * errors that point at `tsconfig.json` instead of at the spawn.
 *
 * Resolution order:
 *  1. The project's own `typescript`, run through `process.execPath`. The child
 *     inherits `NODE_OPTIONS` (which is where Yarn puts `--require .pnp.cjs`),
 *     so this is correct for npm, pnpm, Yarn node-modules and Yarn PnP alike.
 *  2. The detected package manager's own runner, which sets up the resolver
 *     itself when the CLI was invoked from outside it. Resolved without a
 *     shell (`tool-command.ts`), so it starts on Windows too.
 *
 * A call with `--outDir` writes its files whatever the project's tsconfig.json says about output (`output-args.ts`).
 */
export async function runTsc(args: string[], opts: { cwd?: string } = {}): Promise<void> {
  const cwd = opts.cwd ?? process.cwd();
  const compilerArgs = [...args, ...outputArgs(args, cwd)];

  const projectTsc = resolveProjectTsc(cwd);
  if (projectTsc) {
    await runCmd(process.execPath, [projectTsc, ...compilerArgs], { cwd });
    return;
  }

  const manager = detectPackageManager(cwd);
  const { command, args: commandArgs } = packageManagerTscCommand(manager, compilerArgs);
  try {
    // #731 — on Windows yarn/pnpm/npx are `.cmd` shims a shell-less spawn cannot start.
    await runTool(packageManagerCommand(command, commandArgs), { cwd });
  } catch (err) {
    throw new Error(
      `Could not run the TypeScript compiler via \`${command}\`.\n` +
        `  ${(err as Error).message}\n` +
        `Hint: no local \`typescript\` was resolvable from ${cwd}. Add it to the project ` +
        `(\`${manager} add -D typescript\`) so the build can run it directly.`,
      { cause: err },
    );
  }
}

/**
 * Run the TypeScript compiler on `files` with the command-line options alone, as `tsc file.ts` did up to
 * TypeScript 5. TypeScript 6 refuses files given on the command line under a folder that has a
 * tsconfig.json (TS5112), and only it knows `--ignoreConfig`, so the files go through a temporary config
 * in `cwd`, where `tsc` finds type roots as it does for command-line files. The config keeps `strict` off,
 * the default up to TypeScript 5 that 6 turns on.
 */
export async function runTscOnFiles(files: string[], args: string[], opts: { cwd?: string } = {}): Promise<void> {
  const cwd = opts.cwd ?? process.cwd();
  const project = path.join(cwd, `.frontmcp-build-${process.pid}.tsconfig.json`);
  await writeJSON(project, {
    compilerOptions: { strict: false },
    files: files.map((file) => path.resolve(cwd, file)),
  });
  try {
    await runTsc(['--project', project, ...args], { cwd });
  } finally {
    await rm(project, { force: true });
  }
}
