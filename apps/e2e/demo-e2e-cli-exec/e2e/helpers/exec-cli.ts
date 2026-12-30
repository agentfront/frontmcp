import { execFileSync, spawn, type ChildProcess } from 'child_process';
import type { StdioOptions } from 'node:child_process';
import * as path from 'path';

import { chmod, fileExists, writeFile } from '@frontmcp/utils';

const APP_NAME = 'cli-exec-demo';
const FIXTURE_DIR = path.resolve(__dirname, '../../fixture');
// Build targets output to dist/{target}/ subdirectories
const DIST_DIR = path.join(FIXTURE_DIR, 'dist', 'cli');
const CLI_BUNDLE = path.join(DIST_DIR, 'cli-exec-demo-cli.bundle.js');
const SERVER_BUNDLE = path.join(DIST_DIR, 'cli-exec-demo.bundle.js');
const MANIFEST = path.join(DIST_DIR, 'cli-exec-demo.manifest.json');

// SEA build support — separate output dir to avoid interfering with regular builds
const SEA_DIST_DIR = path.join(FIXTURE_DIR, 'dist-sea', 'cli');
const SEA_CLI_BINARY = path.join(SEA_DIST_DIR, `${APP_NAME}-cli-bin`);

let buildDone = false;
let seaBuildDone = false;
let seaBuildAvailable = false;

export function getFixtureDir(): string {
  return FIXTURE_DIR;
}

export function getDistDir(): string {
  return DIST_DIR;
}

export function getCliBundlePath(): string {
  return CLI_BUNDLE;
}

export function getServerBundlePath(): string {
  return SERVER_BUNDLE;
}

export function getManifestPath(): string {
  return MANIFEST;
}

export async function ensureBuild(): Promise<string> {
  if (buildDone) return DIST_DIR;

  const rootDir = path.resolve(FIXTURE_DIR, '../../../..');
  const frontmcpBin = path.join(rootDir, 'libs', 'cli', 'dist', 'src', 'core', 'cli.js');

  console.log('[e2e] Building CLI exec bundle...');
  try {
    execFileSync('node', [frontmcpBin, 'build', '--target', 'cli', '--js'], {
      cwd: FIXTURE_DIR,
      stdio: 'pipe',
      timeout: 90000,
      env: { ...process.env, NODE_ENV: 'production' },
    });
  } catch (err: unknown) {
    const { stdout, stderr } = err as { stdout?: Buffer; stderr?: Buffer };
    throw new Error(`The fixture build failed:\n${stdout ?? ''}${stderr ?? ''}`, { cause: err });
  }
  console.log('[e2e] Build complete.');

  buildDone = true;
  return DIST_DIR;
}

export interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export function runCli(args: string[], extraEnv?: Record<string, string>): CliResult {
  return runCliBundle(CLI_BUNDLE, args, extraEnv);
}

/** Run a generated CLI bundle, such as one a test built in a scratch project, from its own directory. */
export function runCliBundle(bundle: string, args: string[], extraEnv?: Record<string, string>): CliResult {
  try {
    const stdout = execFileSync('node', [bundle, ...args], {
      cwd: path.dirname(bundle),
      timeout: 30000,
      encoding: 'utf-8',
      env: { ...process.env, NODE_ENV: 'test', ...extraEnv },
    });
    return { stdout: stdout.toString(), stderr: '', exitCode: 0 };
  } catch (err: unknown) {
    const error = err as { stdout?: string | Buffer; stderr?: string | Buffer; status?: number };
    return {
      stdout: (error.stdout || '').toString(),
      stderr: (error.stderr || '').toString(),
      exitCode: error.status ?? 1,
    };
  }
}

// ─── FrontMCP CLI Helpers ─────────────────────────────────────────────────────

const ROOT_DIR = path.resolve(__dirname, '../../../../..');
const FRONTMCP_BIN = path.join(ROOT_DIR, 'libs', 'cli', 'dist', 'src', 'core', 'cli.js');

/**
 * Run the frontmcp CLI binary directly (not a bundled demo app).
 * Used for testing CLI-level commands like `skills search`, `skills list`, etc.
 * Resolves @frontmcp/skills via monorepo workspace symlinks.
 */
export function runFrontmcpCli(
  args: string[],
  extraEnv?: Record<string, string>,
  cwd = ROOT_DIR,
  timeoutMs = 30000,
): CliResult {
  try {
    const stdout = execFileSync('node', [FRONTMCP_BIN, ...args], {
      cwd,
      timeout: timeoutMs,
      encoding: 'utf-8',
      env: { ...process.env, NODE_ENV: 'test', ...extraEnv },
    });
    return { stdout: stdout.toString(), stderr: '', exitCode: 0 };
  } catch (err: unknown) {
    const error = err as { stdout?: string | Buffer; stderr?: string | Buffer; status?: number };
    return {
      stdout: (error.stdout || '').toString(),
      stderr: (error.stderr || '').toString(),
      exitCode: error.status ?? 1,
    };
  }
}

/**
 * `runFrontmcpCli()` without blocking: the test process keeps serving its sockets while the CLI runs.
 *
 * @param onSpawn - Gets the CLI process once it starts, for a test that signals it
 */
export function runFrontmcpCliAsync(
  args: string[],
  cwd: string,
  timeoutMs: number,
  extraEnv?: Record<string, string>,
  onSpawn?: (child: ChildProcess) => void,
): Promise<CliResult> {
  return runProgramAsync('node', [FRONTMCP_BIN, ...args], cwd, timeoutMs, extraEnv, undefined, onSpawn);
}

/**
 * `runCliBundle()` without blocking, for a command that reaches a server the test process runs.
 *
 * @param stdin - What the command reads from standard input, which is then closed; a pipe, so never a terminal
 */
export function runCliBundleAsync(
  bundle: string,
  args: string[],
  extraEnv?: Record<string, string>,
  stdin?: string,
): Promise<CliResult> {
  return runNodeAsync([bundle, ...args], path.dirname(bundle), 30000, extraEnv, stdin);
}

/**
 * Writes an `npm` into `binDir` whose `install` links the workspace's node_modules instead of asking a registry, which
 * has no version of this build. Returns the environment that puts it first on PATH.
 */
export async function npmStandIn(binDir: string): Promise<{ PATH: string }> {
  const npm = path.join(binDir, 'npm');
  const nodeModules = path.join(ROOT_DIR, 'node_modules');
  await writeFile(npm, `#!/bin/sh\n[ "$1" = install ] || exit 0\nln -sfn "${nodeModules}" node_modules\n`);
  await chmod(npm, 0o755);
  return { PATH: `${binDir}${path.delimiter}${process.env['PATH']}` };
}

/** Run a command line with `sh -c`, as a coding agent runs one it read, without blocking the test process. */
export function runShellAsync(commandLine: string, cwd: string, extraEnv?: Record<string, string>): Promise<CliResult> {
  return runProgramAsync('sh', ['-c', commandLine], cwd, 30000, extraEnv);
}

function runNodeAsync(
  nodeArgs: string[],
  cwd: string,
  timeoutMs: number,
  extraEnv?: Record<string, string>,
  stdin?: string,
): Promise<CliResult> {
  return runProgramAsync('node', nodeArgs, cwd, timeoutMs, extraEnv, stdin);
}

function runProgramAsync(
  program: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  extraEnv?: Record<string, string>,
  stdin?: string,
  onSpawn?: (child: ChildProcess) => void,
): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = spawn(program, args, {
      cwd,
      env: { ...process.env, NODE_ENV: 'test', ...extraEnv },
    });
    onSpawn?.(child);
    if (stdin !== undefined) child.stdin.end(stdin);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data: Buffer) => {
      stdout += data.toString();
    });
    child.stderr.on('data', (data: Buffer) => {
      stderr += data.toString();
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code ?? 1 });
    });
  });
}

/**
 * Spawn a long-running server process (CLI serve or server bundle).
 * Returns the ChildProcess for manual lifecycle management.
 */
export function spawnServer(
  command: string[],
  extraEnv?: Record<string, string>,
  stdio: StdioOptions = 'inherit',
): ChildProcess {
  const [bin, ...args] = command;
  return spawn(bin, args, {
    cwd: DIST_DIR,
    env: { ...process.env, NODE_ENV: 'test', ...extraEnv },
    stdio,
  });
}

export function spawnCli(args: string[], timeoutMs = 3000, extraEnv?: Record<string, string>): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = spawn('node', [CLI_BUNDLE, ...args], {
      cwd: DIST_DIR,
      env: { ...process.env, NODE_ENV: 'test', ...extraEnv },
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (data: Buffer) => {
      stdout += data.toString();
    });
    child.stderr.on('data', (data: Buffer) => {
      stderr += data.toString();
    });

    const timer = setTimeout(() => {
      child.kill('SIGINT');
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: stderr + err.message, exitCode: 1 });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code ?? 0 });
    });
  });
}

// ─── SEA Build Helpers ──────────────────────────────────────────────────────

export function getSeaDistDir(): string {
  return SEA_DIST_DIR;
}

export function getSeaCliBinaryPath(): string {
  return SEA_CLI_BINARY;
}

export function isSeaBuildAvailable(): boolean {
  return seaBuildAvailable;
}

/**
 * Build the fixture with SEA enabled into a separate dist-sea/ directory.
 * Returns true if the SEA CLI binary was produced, false if SEA packaging
 * failed (e.g., missing postject or codesign).
 */
export async function ensureSeaBuild(): Promise<boolean> {
  if (seaBuildDone) return seaBuildAvailable;

  const rootDir = path.resolve(FIXTURE_DIR, '../../../..');
  const frontmcpBin = path.join(rootDir, 'libs', 'cli', 'dist', 'src', 'core', 'cli.js');

  console.log('[e2e:sea] Building CLI exec bundle with SEA...');
  try {
    execFileSync('node', [frontmcpBin, 'build', '--target', 'cli', '--out-dir', 'dist-sea'], {
      cwd: FIXTURE_DIR,
      stdio: 'pipe',
      timeout: 180000,
      env: { ...process.env, NODE_ENV: 'production' },
    });
    console.log('[e2e:sea] SEA build complete.');
  } catch (err: unknown) {
    const error = err as { stderr?: string | Buffer };
    console.warn(
      '[e2e:sea] SEA build failed (CLI bundle may still be available):',
      (error.stderr || '').toString().slice(0, 300),
    );
  }

  seaBuildAvailable = await fileExists(SEA_CLI_BINARY);
  seaBuildDone = true;

  if (seaBuildAvailable) {
    console.log(`[e2e:sea] SEA CLI binary available: ${SEA_CLI_BINARY}`);
  } else {
    console.warn('[e2e:sea] SEA CLI binary not available — SEA daemon tests will be skipped.');
  }

  return seaBuildAvailable;
}

/**
 * Run the SEA CLI binary directly (not via node).
 */
export function runSeaCli(args: string[], extraEnv?: Record<string, string>): CliResult {
  try {
    const stdout = execFileSync(SEA_CLI_BINARY, args, {
      cwd: SEA_DIST_DIR,
      timeout: 30000,
      encoding: 'utf-8',
      env: { ...process.env, NODE_ENV: 'test', ...extraEnv },
    });
    return { stdout: stdout.toString(), stderr: '', exitCode: 0 };
  } catch (err: unknown) {
    const error = err as { stdout?: string | Buffer; stderr?: string | Buffer; status?: number };
    return {
      stdout: (error.stdout || '').toString(),
      stderr: (error.stderr || '').toString(),
      exitCode: error.status ?? 1,
    };
  }
}
