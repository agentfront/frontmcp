/**
 * @file test-server.ts
 * @description Test server management for E2E testing
 */

import { execFile, spawn, type ChildProcess } from 'child_process';
import { connect } from 'net';

import { ServerStartError } from '../errors';
import { pidIsAlive, reservePort } from './port-registry';

// Longer than a FrontMCP server's own 10s shutdown deadline (#712)
const SERVER_EXIT_TIMEOUT_MS = 12_000;
// How long the server alone gets to exit on SIGTERM, then the processes it was started through to follow it
const SERVER_TERM_TIMEOUT_MS = 5_000;
const WRAPPER_EXIT_MS = 1_000;

// Environment variable to enable debug output for all test servers
const DEBUG_SERVER = process.env['DEBUG_SERVER'] === '1' || process.env['DEBUG'] === '1';

// ═══════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════

export interface TestServerOptions {
  /** Port to run the server on (default: from project range or random) */
  port?: number;
  /** E2E project name for port range allocation */
  project?: string;
  /** Command to start the server */
  command?: string;
  /** Working directory */
  cwd?: string;
  /** Environment variables */
  env?: Record<string, string>;
  /** Timeout for server startup in milliseconds (default: 30000) */
  startupTimeout?: number;
  /** Path to check for server readiness (default: /health) */
  healthCheckPath?: string;
  /** Enable debug logging */
  debug?: boolean;
}

export interface TestServerInfo {
  /** Base URL of the server */
  baseUrl: string;
  /** Port the server is running on */
  port: number;
  /**
   * Process ID of the server: the process listening on `port` when it can be found, otherwise the
   * pid of the shell the command was spawned through.
   */
  pid?: number;
  /** Process ID of the shell the command was spawned through */
  shellPid?: number;
}

// ═══════════════════════════════════════════════════════════════════
// TEST SERVER CLASS
// ═══════════════════════════════════════════════════════════════════

/**
 * Manages test server lifecycle for E2E testing
 *
 * @example
 * ```typescript
 * // Start a server with custom command
 * const server = await TestServer.start({
 *   command: 'node dist/main.js',
 *   port: 3003,
 *   cwd: './apps/my-server',
 * });
 *
 * // Or start an Nx project
 * const server = await TestServer.startNx('demo-public', { port: 3003 });
 *
 * // Use the server
 * console.log(server.info.baseUrl); // http://localhost:3003
 *
 * // Stop when done
 * await server.stop();
 * ```
 */
export class TestServer {
  private process: ChildProcess | null = null;
  private readonly options: Required<Omit<TestServerOptions, 'project'>> & { project?: string };
  private _info: TestServerInfo;
  private logs: string[] = [];
  /** Frees the port reservation (socket and cross-process lock); held until stop() */
  private portRelease: (() => Promise<void>) | null = null;
  /** Frees only the reservation socket, just before the server is spawned */
  private portReleaseSocket: (() => Promise<void>) | null = null;

  private constructor(
    options: TestServerOptions,
    port: number,
    portRelease?: () => Promise<void>,
    portReleaseSocket?: () => Promise<void>,
  ) {
    this.options = {
      port,
      project: options.project,
      command: options.command ?? '',
      cwd: options.cwd ?? process.cwd(),
      env: options.env ?? {},
      startupTimeout: options.startupTimeout ?? 30000,
      healthCheckPath: options.healthCheckPath ?? '/health',
      debug: options.debug ?? DEBUG_SERVER,
    };
    this.portRelease = portRelease ?? null;
    this.portReleaseSocket = portReleaseSocket ?? portRelease ?? null;

    this._info = {
      baseUrl: `http://localhost:${port}`,
      port,
    };
  }

  /**
   * Start a test server with custom command
   */
  static async start(options: TestServerOptions): Promise<TestServer> {
    const project = options.project ?? 'default';
    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const { port, release, releaseSocket } = await reservePort(project, options.port);
      const server = new TestServer(options, port, release, releaseSocket);

      try {
        await server.startProcess();
        return server;
      } catch (error) {
        try {
          await server.stop();
        } catch (cleanupError) {
          if (options.debug || DEBUG_SERVER) {
            const msg = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
            console.warn(`[TestServer] Cleanup failed after startup error: ${msg}`);
          }
        }

        const isEADDRINUSE =
          error instanceof Error &&
          (error.message.includes('EADDRINUSE') || server.getLogs().some((l) => l.includes('EADDRINUSE')));

        if (isEADDRINUSE && attempt < maxAttempts) {
          const delayMs = attempt * 500;
          if (options.debug || DEBUG_SERVER) {
            console.warn(
              `[TestServer] EADDRINUSE on port ${port}, retrying in ${delayMs}ms (attempt ${attempt}/${maxAttempts})`,
            );
          }
          await sleep(delayMs);
          continue;
        }

        throw error;
      }
    }

    // Unreachable, but TypeScript requires a return
    throw new Error(`[TestServer] Failed to start after ${maxAttempts} attempts`);
  }

  /**
   * Start an Nx project as test server
   */
  static async startNx(project: string, options: Partial<TestServerOptions> = {}): Promise<TestServer> {
    // Validate project name contains only safe characters to prevent shell injection
    if (!/^[\w-]+$/.test(project)) {
      throw new Error(
        `Invalid project name: ${project}. Must contain only alphanumeric, underscore, and hyphen characters.`,
      );
    }

    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const { port, release, releaseSocket } = await reservePort(project, options.port);

      const serverOptions: TestServerOptions = {
        ...options,
        port,
        project,
        command: `npx nx serve ${project} --port ${port}`,
        cwd: options.cwd ?? process.cwd(),
      };

      const server = new TestServer(serverOptions, port, release, releaseSocket);
      try {
        await server.startProcess();
        return server;
      } catch (error) {
        try {
          await server.stop();
        } catch (cleanupError) {
          if (options.debug || DEBUG_SERVER) {
            const msg = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
            console.warn(`[TestServer] Cleanup failed after startup error: ${msg}`);
          }
        }

        const isEADDRINUSE =
          error instanceof Error &&
          (error.message.includes('EADDRINUSE') || server.getLogs().some((l) => l.includes('EADDRINUSE')));

        if (isEADDRINUSE && attempt < maxAttempts) {
          const delayMs = attempt * 500;
          if (options.debug || DEBUG_SERVER) {
            console.warn(
              `[TestServer] EADDRINUSE on port ${port}, retrying in ${delayMs}ms (attempt ${attempt}/${maxAttempts})`,
            );
          }
          await sleep(delayMs);
          continue;
        }

        throw error;
      }
    }

    // Unreachable, but TypeScript requires a return
    throw new Error(`[TestServer] Failed to start after ${maxAttempts} attempts`);
  }

  /**
   * Create a test server connected to an already running server
   */
  static connect(baseUrl: string): TestServer {
    const url = new URL(baseUrl);
    const port = parseInt(url.port, 10) || (url.protocol === 'https:' ? 443 : 80);

    const server = new TestServer(
      {
        command: '',
        port,
      },
      port,
    );

    server._info = {
      baseUrl: baseUrl.replace(/\/$/, ''),
      port,
    };

    return server;
  }

  /**
   * Get server information
   */
  get info(): TestServerInfo {
    return { ...this._info };
  }

  /**
   * Stop the test server
   */
  async stop(): Promise<void> {
    try {
      await this.stopProcess();
    } finally {
      if (this.portRelease) {
        await this.portRelease();
        this.portRelease = null;
      }
      this.portReleaseSocket = null;
    }
  }

  private async stopProcess(): Promise<void> {
    if (this.process) {
      this.log('Stopping server...');
      const serverPid = this._info.pid !== this._info.shellPid ? this._info.pid : undefined;

      // If the shell already exited, the server it started may still be running
      if (this.process.exitCode !== null || this.process.signalCode !== null) {
        this.log(`Server already exited (code: ${this.process.exitCode}, signal: ${this.process.signalCode})`);
        this.process = null;
        if (serverPid !== undefined) signalIfRunning(serverPid, 'SIGTERM');
        await this.waitForServerGone(serverPid);
        return;
      }

      const child = this.process;
      const exitPromise = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      const childExited = () => child.exitCode !== null || child.signalCode !== null;

      // The server alone first: a wrapper such as the tsx CLI SIGKILLs a child that takes a relayed signal after 60 ms
      if (serverPid !== undefined && pidIsAlive(serverPid)) {
        signalIfRunning(serverPid, 'SIGTERM');
        await Promise.race([exitPromise, waitForPidExit(serverPid, SERVER_TERM_TIMEOUT_MS)]);
        if (!childExited()) await Promise.race([exitPromise, sleep(WRAPPER_EXIT_MS)]);
      }

      // Then the whole process group, for whatever is left, even once the shell has exited
      const pid = child.pid;
      const signalGroup = (signal: NodeJS.Signals): void => {
        try {
          if (pid !== undefined) {
            process.kill(-pid, signal);
          } else {
            child.kill(signal);
          }
        } catch {
          child.kill(signal);
        }
      };
      signalGroup('SIGTERM');

      // Force kill after timeout (but still wait for actual exit)
      const killTimeout = setTimeout(() => {
        this.log('Force killing server after timeout...');
        signalGroup('SIGKILL');
      }, 5000);

      // An exited shell's 'exit' event has already fired
      if (!childExited()) await exitPromise;
      await waitForGroupExit(pid, SERVER_TERM_TIMEOUT_MS + WRAPPER_EXIT_MS);
      clearTimeout(killTimeout);
      this.process = null;
      await this.waitForServerGone(serverPid);
      this.log('Server stopped');
    }
  }

  /**
   * Wait until the server process has exited and its port refuses connections. A server that
   * drains on SIGTERM can keep listening after the shell it was started through has exited.
   */
  private async waitForServerGone(serverPid: number | undefined): Promise<void> {
    const deadline = Date.now() + SERVER_EXIT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const serverRunning = serverPid !== undefined && pidIsAlive(serverPid);
      if (!serverRunning && !(await acceptsConnections(this._info.port))) return;
      await sleep(100);
    }
    if (serverPid !== undefined && pidIsAlive(serverPid)) {
      this.log('Force killing server process after timeout...');
      signalIfRunning(serverPid, 'SIGKILL');
    }
  }

  /**
   * Wait for server to be ready
   */
  async waitForReady(timeout?: number): Promise<void> {
    const timeoutMs = timeout ?? this.options.startupTimeout;
    const deadline = Date.now() + timeoutMs;
    const checkInterval = 100;

    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${this._info.baseUrl}${this.options.healthCheckPath}`, {
          method: 'GET',
          signal: AbortSignal.timeout(1000),
        });

        if (response.ok || response.status === 404) {
          // 404 is okay - it means the server is running but might not have a health endpoint
          this.log('Server is ready');
          return;
        }
      } catch {
        // Server not ready yet
      }

      await sleep(checkInterval);
    }

    throw new Error(`Server did not become ready within ${timeoutMs}ms`);
  }

  /**
   * Restart the server
   */
  async restart(): Promise<void> {
    // The port reservation is kept across a restart so nobody else can take the port in between
    await this.stopProcess();
    await this.startProcess();
  }

  /**
   * Get captured server logs
   */
  getLogs(): string[] {
    return [...this.logs];
  }

  /**
   * Clear captured logs
   */
  clearLogs(): void {
    this.logs = [];
  }

  // ═══════════════════════════════════════════════════════════════════
  // PRIVATE METHODS
  // ═══════════════════════════════════════════════════════════════════

  private async startProcess(): Promise<void> {
    if (!this.options.command) {
      // No command means we're connecting to an existing server
      await this.waitForReady();
      return;
    }

    this.log(`Starting server: ${this.options.command}`);

    const env = {
      ...process.env,
      ...this.options.env,
      PORT: String(this.options.port),
    };
    const runtimeEnv = withWorkspaceProtocolFallback(env, this.options.cwd);

    // Release the reservation socket just before spawning so the server can bind the port
    // (the cross-process lock stays until stop())
    if (this.portReleaseSocket) {
      await this.portReleaseSocket();
      this.portReleaseSocket = null;
      // Brief delay to allow OS to fully release the socket
      await sleep(300);
    }

    // Use shell: true to handle complex commands with quoted arguments
    // This avoids fragile command parsing with split(' ')
    this.process = spawn(this.options.command, [], {
      cwd: this.options.cwd,
      env: runtimeEnv,
      shell: true,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // pid can be undefined if spawn fails. This is the shell's pid; the server's own pid is
    // looked up once it is listening.
    this._info.pid = this.process.pid;
    this._info.shellPid = this.process.pid;

    // Track process exit for early failure detection
    let processExited = false;
    let exitCode: number | null = null;
    let exitError: Error | null = null;

    // Capture stdout
    this.process.stdout?.on('data', (data: Buffer) => {
      const text = data.toString();
      this.logs.push(text);
      if (this.options.debug) {
        console.log('[SERVER]', text);
      }
    });

    // Capture stderr
    this.process.stderr?.on('data', (data: Buffer) => {
      const text = data.toString();
      this.logs.push(`[ERROR] ${text}`);
      if (this.options.debug) {
        console.error('[SERVER ERROR]', text);
      }
    });

    // Handle spawn errors to prevent unhandled error events
    this.process.on('error', (err) => {
      this.logs.push(`[SPAWN ERROR] ${err.message}`);
      exitError = err;
      if (this.options.debug) {
        console.error('[SERVER SPAWN ERROR]', err);
      }
    });

    // Handle process exit once its output is read in full - track early failures
    this.process.once('close', (code) => {
      processExited = true;
      exitCode = code;
      this.log(`Server process exited with code ${code}`);
    });

    // Wait for server to be ready, but detect early process exit
    try {
      await this.waitForReadyWithExitDetection(() => {
        if (exitError) {
          return { exited: true, error: exitError };
        }
        if (processExited) {
          const allLogs = this.logs.join('\n');
          const errorLogs = this.logs
            .filter((l) => l.includes('[ERROR]') || l.toLowerCase().includes('error'))
            .join('\n');
          return {
            exited: true,
            error: new ServerStartError(
              `Server process exited unexpectedly with code ${exitCode}.\n\n` +
                `Command: ${this.options.command}\n` +
                `CWD: ${this.options.cwd}\n` +
                `Port: ${this.options.port}\n\n` +
                `=== Error Logs ===\n${errorLogs || 'No error logs captured'}\n\n` +
                `=== Full Logs ===\n${allLogs || 'No logs captured'}`,
            ),
          };
        }
        return { exited: false };
      });
    } catch (error) {
      // Always print logs on startup failure for debugging
      this.printLogsOnFailure('Server startup failed');
      throw error;
    }
  }

  /**
   * Print server logs on failure for debugging
   */
  private printLogsOnFailure(context: string): void {
    const allLogs = this.logs.join('\n');
    if (allLogs) {
      console.error(`\n[TestServer] ${context}`);
      console.error(`[TestServer] Command: ${this.options.command}`);
      console.error(`[TestServer] Port: ${this.options.port}`);
      console.error(`[TestServer] CWD: ${this.options.cwd}`);
      console.error(`[TestServer] === Server Logs ===\n${allLogs}`);
      console.error(`[TestServer] === End Logs ===\n`);
    }
  }

  /**
   * Wait for server to be ready, but also detect early process exit
   */
  private async waitForReadyWithExitDetection(checkExit: () => { exited: boolean; error?: Error }): Promise<void> {
    const timeoutMs = this.options.startupTimeout;
    const deadline = Date.now() + timeoutMs;
    const checkInterval = 100;
    let lastHealthCheckError: string | null = null;
    let healthCheckAttempts = 0;

    this.log(`Waiting for server to be ready (timeout: ${timeoutMs}ms)...`);

    while (Date.now() < deadline) {
      // Check if process has exited before continuing to poll
      const exitStatus = checkExit();
      if (exitStatus.exited) {
        throw exitStatus.error ?? new ServerStartError('Server process exited unexpectedly');
      }
      // Reported as EADDRINUSE, so that start() goes on with another port
      if (this.lacksLocalhost()) {
        throw new ServerStartError(
          `EADDRINUSE: port ${this.options.port} is taken on the other loopback address, so the server does not answer ${this._info.baseUrl}`,
        );
      }

      healthCheckAttempts++;
      try {
        const healthUrl = `${this._info.baseUrl}${this.options.healthCheckPath}`;
        const response = await fetch(healthUrl, {
          method: 'GET',
          signal: AbortSignal.timeout(1000),
        });

        if (response.ok || response.status === 404) {
          // 404 is okay - it means the server is running but might not have a health endpoint
          this.log(`Server is ready after ${healthCheckAttempts} health check attempts`);
          const listeningPid = await findListeningPid(this.options.port);
          if (listeningPid !== undefined) this._info.pid = listeningPid;
          return;
        }
        lastHealthCheckError = `HTTP ${response.status}: ${response.statusText}`;
      } catch (err) {
        // Server not ready yet - capture error for debugging
        lastHealthCheckError = err instanceof Error ? err.message : String(err);
      }

      // Log progress every 5 seconds
      const elapsed = Date.now() - (deadline - timeoutMs);
      if (elapsed > 0 && elapsed % 5000 < checkInterval) {
        this.log(
          `Still waiting for server... (${Math.round(elapsed / 1000)}s elapsed, last error: ${lastHealthCheckError})`,
        );
      }

      await sleep(checkInterval);
    }

    // Final check before throwing timeout error
    const finalExitStatus = checkExit();
    if (finalExitStatus.exited) {
      throw finalExitStatus.error ?? new ServerStartError('Server process exited unexpectedly');
    }

    // Build detailed timeout error
    const allLogs = this.logs.join('\n');
    throw new ServerStartError(
      `Server did not become ready within ${timeoutMs}ms.\n\n` +
        `Command: ${this.options.command}\n` +
        `CWD: ${this.options.cwd}\n` +
        `Port: ${this.options.port}\n` +
        `Health check URL: ${this._info.baseUrl}${this.options.healthCheckPath}\n` +
        `Health check attempts: ${healthCheckAttempts}\n` +
        `Last health check error: ${lastHealthCheckError ?? 'none'}\n\n` +
        `=== Server Logs ===\n${allLogs || 'No logs captured'}\n\n` +
        `TIP: Set DEBUG_SERVER=1 or DEBUG=1 environment variable for verbose output`,
    );
  }

  /** Whether a FrontMCP server said that `localhost` may lead to another process (its port on ::1 or 127.0.0.1 is taken). */
  private lacksLocalhost(): boolean {
    return this.logs.some((line) => line.includes(`http://localhost:${this.options.port} may reach`));
  }

  private log(message: string): void {
    if (this.options.debug) {
      console.log(`[TestServer] ${message}`);
    }
  }
}

// ═══════════════════════════════════════════════════════════════════
// UTILITIES
// ═══════════════════════════════════════════════════════════════════

/**
 * Sleep for specified milliseconds
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Wait until no process is left in a process group, or the timeout has passed (POSIX). */
async function waitForGroupExit(groupId: number | undefined, timeoutMs: number): Promise<void> {
  if (groupId === undefined || process.platform === 'win32') return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(-groupId, 0);
    } catch {
      return;
    }
    await sleep(50);
  }
}

/** Wait until a process has exited, or the timeout has passed. */
async function waitForPidExit(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (pidIsAlive(pid) && Date.now() < deadline) await sleep(50);
}

/**
 * Send a signal to a process, ignoring one that has already exited.
 */
function signalIfRunning(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

/**
 * Whether something accepts TCP connections on a local port.
 */
function acceptsConnections(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

/**
 * Find the pid of the process listening on a TCP port (macOS/Linux, via lsof).
 * Best effort: resolves undefined where lsof is unavailable or finds nothing.
 */
function findListeningPid(port: number): Promise<number | undefined> {
  if (process.platform === 'win32') return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { timeout: 2000 }, (error, stdout) => {
      if (error) {
        resolve(undefined);
        return;
      }
      const pid = parseInt(String(stdout).split('\n')[0] ?? '', 10);
      resolve(Number.isInteger(pid) && pid > 0 ? pid : undefined);
    });
  });
}

/**
 * Ensure spawned test servers can resolve the protocol workspace package.
 *
 * Some local installs miss the workspace symlink at `node_modules/@frontmcp/protocol`
 * even though the built package exists under `libs/protocol/dist`. `tsx` does not
 * reliably honor NODE_PATH in this path, so prefer creating the missing workspace
 * link and only fall back to NODE_PATH aliasing when that is not possible.
 */
export function withWorkspaceProtocolFallback(env: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
  if (findInstalledProtocolPackageDir(cwd)) {
    return env;
  }

  try {
    const workspacePackageDir = findWorkspaceProtocolDir(cwd);
    if (!workspacePackageDir) {
      return env;
    }

    ensureWorkspaceProtocolLink(cwd, workspacePackageDir);
    if (findInstalledProtocolPackageDir(cwd)) {
      return env;
    }

    return withProtocolNodePathAlias(env, workspacePackageDir);
  } catch (err) {
    if (DEBUG_SERVER) {
      console.error(
        `[TestServer] Workspace protocol fallback failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return env;
  }
}

function ensureWorkspaceProtocolLink(cwd: string, workspacePackageDir: string): void {
  const fs = require('node:fs');
  const path = require('node:path');

  const nodeModulesDir = findWorkspaceNodeModulesDir(cwd);
  if (!nodeModulesDir) {
    return;
  }
  const scopeDir = path.join(nodeModulesDir, '@frontmcp');

  const aliasPackageDir = path.join(scopeDir, 'protocol');
  if (fs.existsSync(aliasPackageDir)) {
    return;
  }

  fs.mkdirSync(scopeDir, { recursive: true });
  try {
    fs.symlinkSync(workspacePackageDir, aliasPackageDir, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== 'EEXIST') {
      throw error;
    }
  }
}

// NOTE: The helpers below use synchronous node:fs/node:path/node:os because they
// run in a synchronous code path. @frontmcp/utils only provides async FS wrappers,
// so native APIs are required here for existsSync, mkdirSync, and symlinkSync.

function withProtocolNodePathAlias(env: NodeJS.ProcessEnv, workspacePackageDir: string): NodeJS.ProcessEnv {
  const path = require('node:path');

  const aliasRoot = protocolAliasRoot(workspacePackageDir);
  const existingNodePath = env['NODE_PATH'];
  const nodePathEntries = [aliasRoot, ...(existingNodePath ? existingNodePath.split(path.delimiter) : [])].filter(
    Boolean,
  );

  return {
    ...env,
    NODE_PATH: [...new Set(nodePathEntries)].join(path.delimiter),
  };
}

const protocolAliasRoots = new Map<string, string>();

/**
 * A directory where `@frontmcp/protocol` links to the workspace package: created fresh by this
 * process with a random name and owner-only access, reused for its later servers, removed at exit.
 */
function protocolAliasRoot(workspacePackageDir: string): string {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  const existingRoot = protocolAliasRoots.get(workspacePackageDir);
  if (existingRoot) {
    return existingRoot;
  }

  const aliasRoot: string = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-test-node-path-'));
  if (protocolAliasRoots.size === 0) {
    process.once('exit', removeProtocolAliasRoots);
  }
  protocolAliasRoots.set(workspacePackageDir, aliasRoot);
  const scopeDir = path.join(aliasRoot, '@frontmcp');
  fs.mkdirSync(scopeDir);
  fs.symlinkSync(
    workspacePackageDir,
    path.join(scopeDir, 'protocol'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  return aliasRoot;
}

/** Remove the alias directories this process created; the links are removed, not the packages they point to. */
function removeProtocolAliasRoots(): void {
  const fs = require('node:fs');
  for (const aliasRoot of protocolAliasRoots.values()) {
    try {
      fs.rmSync(aliasRoot, { recursive: true, force: true });
    } catch {
      // Best effort at exit
    }
  }
  protocolAliasRoots.clear();
}

/**
 * Walk up from startDir until testFn returns a truthy value, or reach the root.
 */
function findUp<T>(startDir: string, testFn: (dir: string) => T | undefined): T | undefined {
  const path = require('node:path');
  let currentDir = startDir;
  while (true) {
    const result = testFn(currentDir);
    if (result !== undefined) return result;
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) return undefined;
    currentDir = parentDir;
  }
}

function findWorkspaceProtocolDir(startDir: string): string | undefined {
  const fs = require('node:fs');
  const path = require('node:path');
  return findUp(startDir, (dir) => {
    const candidate = path.join(dir, 'libs', 'protocol');
    return fs.existsSync(path.join(candidate, 'dist', 'index.js')) ? candidate : undefined;
  });
}

function findInstalledProtocolPackageDir(startDir: string): string | undefined {
  const fs = require('node:fs');
  const path = require('node:path');
  return findUp(startDir, (dir) => {
    const candidate = path.join(dir, 'node_modules', '@frontmcp', 'protocol');
    return fs.existsSync(path.join(candidate, 'package.json')) ? candidate : undefined;
  });
}

function findWorkspaceNodeModulesDir(startDir: string): string | undefined {
  const fs = require('node:fs');
  const path = require('node:path');
  return findUp(startDir, (dir) => {
    const candidate = path.join(dir, 'node_modules');
    return fs.existsSync(candidate) ? candidate : undefined;
  });
}

// Re-export port registry utilities
export {
  reservePort,
  getProjectPort,
  getProjectPorts,
  getPortRange,
  releaseAllPorts,
  getReservedPorts,
  E2E_PORT_RANGES,
  type E2EProject,
} from './port-registry';
