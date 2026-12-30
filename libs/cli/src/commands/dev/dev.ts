import { type ChildProcess } from 'child_process';
import * as path from 'path';

import { processTreeSpawnOptions, signalProcessTree, stopProcessTree } from '@frontmcp/utils';

import { resolveConfig, type ResolvedFrontMcpConfig } from '../../config';
import { serverRuntimeEnv } from '../../config/deployment-env';
import { absolutizePathOptions, enterConfigRoot } from '../../config/project-root';
import { pickServerDefaults, securityHeadersEnv } from '../../config/security-headers-env';
import { type ParsedArgs } from '../../core/args';
import { c } from '../../core/colors';
import { loadDevEnv } from '../../shared/env';
import { resolveEntry } from '../../shared/fs';
import { missingTsxNotice, projectToolCommand, spawnTool, type ToolCommand } from '../../shared/tool-command';
import { startEventsFile, turnDevEventsOff } from './dev-events-file';
import { findNextFreePort, isPortFree, lookupPortOwner } from './port';

const DEFAULT_DEV_PORT = 3000;

const DEFAULT_EVENTS_FILE = path.join('.frontmcp', 'dev-events.jsonl');

/** How long children get to exit after a shutdown signal before `SIGKILL`. */
const SHUTDOWN_GRACE_MS = 2000;

/** The port `frontmcp dev` asks for before any `--auto-port` pick: `--port`, `PORT`, the config port, else the default. */
export function requestedDevPort(opts: { port?: number; envPort?: string; fallbackPort?: number }): number {
  const explicit =
    opts.port ?? (opts.envPort !== undefined && opts.envPort !== '' ? Number(opts.envPort) : opts.fallbackPort);
  return explicit !== undefined && Number.isFinite(explicit) && explicit > 0 ? explicit : DEFAULT_DEV_PORT;
}

/**
 * Resolve the port the dev child should bind to and report any conflict
 * clearly. Returns the chosen port — or never returns and exits the process
 * with a clear error when the port is busy and `--auto-port` was not set.
 *
 * Issue #398: previously the child crashed with a raw `EADDRINUSE` stack
 * trace; this helper turns that into a one-line message with a suggested
 * remediation and (optionally) the owning process.
 */
export async function resolveDevPort(opts: {
  port?: number;
  autoPort?: boolean;
  showConflict?: boolean;
  envPort?: string | undefined;
  /** The port to use when neither `port` nor `envPort` is set (`transport.http.port`, BC2-022). */
  fallbackPort?: number;
  exit?: (code: number) => never;
  log?: (msg: string) => void;
}): Promise<number> {
  const exit = opts.exit ?? ((code: number) => process.exit(code) as never);
  const log = opts.log ?? ((msg: string) => console.error(msg));
  const port = requestedDevPort(opts);

  if (await isPortFree(port)) return port;

  if (opts.autoPort) {
    const alt = await findNextFreePort(port + 1);
    log(`${c('yellow', '[dev]')} port ${port} is in use; auto-picked ${alt}`);
    return alt;
  }

  // Build a clear, actionable error message.
  const lines = [
    `${c('red', '[dev]')} Port ${port} is already in use — refusing to start.`,
    `${c('gray', '      ')} Retry with one of:`,
    `${c('gray', '        ')} • ${c('bold', `frontmcp dev --port <other-port>`)}`,
    `${c('gray', '        ')} • ${c('bold', `frontmcp dev --auto-port`)}     ${c('gray', '(pick the next free port automatically)')}`,
  ];
  // `PORT` picks the port only when `--port`, the one thing ahead of it, did not.
  if (opts.port === undefined) lines.push(`${c('gray', '        ')} • ${c('bold', `PORT=<other-port> frontmcp dev`)}`);
  if (opts.showConflict) {
    const owner = await lookupPortOwner(port);
    if (owner) {
      lines.push(`${c('gray', '      ')} Holder of ${port}:`);
      for (const row of owner.split('\n')) lines.push(`${c('gray', '        ')} ${row}`);
    } else {
      lines.push(`${c('gray', '      ')} (could not identify the holder of port ${port})`);
    }
  } else {
    lines.push(`${c('gray', '      ')} (pass --show-conflict to print which process is holding the port)`);
  }
  for (const line of lines) log(line);
  return exit(1);
}

/**
 * Build the environment handed to the spawned dev child.
 *
 * The resolved port is exported as `PORT`, and the configured
 * `transport.http.path` (when set) as `FRONTMCP_HTTP_ENTRY_PATH` so the server
 * mounts the MCP endpoint where the generated client URLs point (#446). Both are
 * applied AFTER the inherited env so the dev-resolved values win for this run —
 * the same precedence as `PORT`. A hard-coded `@FrontMcp({ http: { entryPath } })`
 * in metadata still wins over the env (the SDK only reads it as a default).
 */
export function buildDevChildEnv(params: {
  effectiveEnv: NodeJS.ProcessEnv;
  baseEnv: NodeJS.ProcessEnv;
  port: number;
  /**
   * Whether `--port`, `PORT` or an `--auto-port` pick chose the port, which then goes to the child as `PORT`, ahead
   * of `@FrontMcp({ http: { port } })`. Otherwise it is the CLI config port or the default, and goes as
   * `FRONTMCP_HTTP_PORT`, behind it (BC2-022).
   * @default true
   */
  portAheadOfCode?: boolean;
  configHttpPath?: string;
  securityHeadersEnv?: Record<string, string>;
}): NodeJS.ProcessEnv {
  const { effectiveEnv, baseEnv, port, configHttpPath, securityHeadersEnv, portAheadOfCode = true } = params;
  const env: NodeJS.ProcessEnv = {
    ...securityHeadersEnv,
    ...effectiveEnv,
    ...baseEnv,
    ...(portAheadOfCode ? { PORT: String(port) } : { FRONTMCP_HTTP_PORT: String(port) }),
    ...(configHttpPath !== undefined ? { FRONTMCP_HTTP_ENTRY_PATH: configHttpPath } : {}),
  };
  // A PORT from the config's env overlays would win over the code's port, which the config port does not
  if (!portAheadOfCode) delete env['PORT'];
  // A server without NODE_ENV runs as in production: `frontmcp dev` runs it in development unless told otherwise
  env['FRONTMCP_DEV'] ??= '1';
  return env;
}

/**
 * Everything `frontmcp dev` (HTTP or `--stdio`) needs before it spawns the
 * server: project root, entry, port and the child env.
 */
export interface DevLaunch {
  /** Directory the command runs from — the folder holding a `frontmcp.config.*` found above the cwd. */
  cwd: string;
  /** Set when the command moved to the config's folder (#679). */
  movedFrom?: string;
  entry: string;
  port: number;
  /** `transport.http.path`, exported to the child as `FRONTMCP_HTTP_ENTRY_PATH`. */
  configHttpPath?: string;
  /** The absolute path of the dev events file; unset with `--no-events`. */
  eventsFile?: string;
  childEnv: NodeJS.ProcessEnv;
  resolved: ResolvedFrontMcpConfig;
}

export interface ResolveDevLaunchOptions {
  /**
   * Pick a free port when none was chosen (no `--port`, `transport.http.port`
   * or `PORT`). The stdio bridge sets this: its loopback port is internal, so a
   * busy default must not stop it from starting.
   */
  autoPortWhenUnset?: boolean;
  /**
   * `false` when nothing will listen on the port (`--stdio --serve`): skip the
   * busy-port check instead of refusing to start over a port nobody uses.
   */
  listens?: boolean;
  /** Where notices (port, `.env`) go; `--stdio` keeps stdout for JSON-RPC. */
  log?: (msg: string) => void;
  /** The child sends its dev events over IPC and this process writes the file (`--stdio --serve`). */
  eventsOverIpc?: boolean;
}

/**
 * Resolve config, project root, entry, port and child env for `frontmcp dev`.
 *
 * Issue #400 — precedence is CLI flag > frontmcp.config field > built-in
 * default; `env.shared`/`env.dev` overlays apply. Issue #679 — a config found
 * above the cwd makes its folder the project root (see `enterConfigRoot`).
 */
export async function resolveDevLaunch(opts: ParsedArgs, options: ResolveDevLaunchOptions = {}): Promise<DevLaunch> {
  const invocationCwd = process.cwd();
  const resolved = await resolveConfig({
    cwd: invocationCwd,
    mode: 'dev',
    configPath: typeof opts.config === 'string' ? opts.config : undefined,
  });
  const cwd = enterConfigRoot(resolved, invocationCwd);
  // Paths typed on the command line keep meaning what the user typed.
  const args = cwd === invocationCwd ? opts : absolutizePathOptions(opts, ['entry', 'eventsFile'], invocationCwd);
  const cfg = resolved.config;

  const cliEntry = typeof args.entry === 'string' ? args.entry : undefined;
  const configEntry = typeof cfg?.entry === 'string' ? cfg.entry : undefined;
  const entry = await resolveEntry(cwd, cliEntry ?? configEntry);

  // Load .env and .env.local files (these win over config env overlays for
  // parity with existing behavior — file-based env is the deployment escape
  // hatch and shouldn't be silently overridden by committed config).
  loadDevEnv(cwd, options.log);

  // Resolve the port BEFORE spawning tsx so EADDRINUSE produces a clean
  // one-line error instead of a raw node:net stack trace (issue #398).
  //
  // Two caveats worth knowing about this pre-flight check:
  //   1. TOCTOU — between this probe returning and the child actually binding,
  //      another process can grab the port. We accept that race: this is a
  //      dev-time tool, the worst case reverts to the prior behaviour (the
  //      child surfaces a raw EADDRINUSE), and the common case (port already
  //      busy at startup) is the one we wanted to fix.
  //   2. One port order decides the child's port (BC2-022): `--port`, then `PORT` (the shell's, or the
  //      `.env` one loadDevEnv put in process.env), go to the child as `PORT`, which wins over a hard-coded
  //      `@FrontMcp({ http: { port } })`. `transport.http.port` and the default go as `FRONTMCP_HTTP_PORT`,
  //      which such a hard-coded port wins over: the probe is then advisory only. Documented at
  //      https://frontmcp.dev/reference/cli#frontmcp-dev.
  const cliPort = typeof args.port === 'number' ? args.port : args.port ? Number(args.port) : undefined;
  const configPort = cfg?.transport?.http?.port;
  const envPort = process.env['PORT'];
  const envPortSet = envPort !== undefined && envPort !== '';
  const portChosen = cliPort !== undefined || configPort !== undefined || envPortSet;
  if ((cfg?.transport?.http as { preferEnvPort?: unknown } | undefined)?.preferEnvPort !== undefined) {
    (options.log ?? ((msg: string) => console.error(msg)))(
      `${c('yellow', '[dev]')} transport.http.preferEnvPort is no longer an option and is ignored: PORT always wins ` +
        'over transport.http.port. Remove it from frontmcp.config. See ' +
        'https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md' +
        '#bc2-022-one-port-precedence-with-the-process-environment-first',
    );
  }
  const port =
    options.listens === false
      ? (cliPort ?? (Number(envPort) || configPort || DEFAULT_DEV_PORT))
      : await resolveDevPort({
          port: cliPort,
          autoPort: !!args.autoPort || (!!options.autoPortWhenUnset && !portChosen),
          showConflict: !!args.showConflict,
          envPort,
          fallbackPort: configPort,
          log: options.log,
        });
  // A port the stdio bridge or `--auto-port` picked must be the one the server listens on, so it goes ahead of code
  // So does the port a `--tunnel` forwards to: a hard-coded `http.port` would leave the tunnel pointing at nothing
  const portAheadOfCode =
    cliPort !== undefined ||
    envPortSet ||
    !!options.autoPortWhenUnset ||
    !!args.tunnel ||
    port !== requestedDevPort({ port: cliPort, envPort, fallbackPort: configPort });

  // Issue #446 — honor the configured MCP mount path in dev. `transport.http.path`
  // already drives the generated client URLs (eject); propagate it to the spawned
  // server via FRONTMCP_HTTP_ENTRY_PATH so the endpoint is actually mounted there
  // (the SDK's httpOptionsSchema.entryPath default reads this env). Same precedence
  // caveat as PORT: a hard-coded `@FrontMcp({ http: { entryPath } })` still wins.
  const configHttpPath = typeof cfg?.transport?.http?.path === 'string' ? cfg.transport.http.path : undefined;

  // Issue #400 — env overlays from `frontmcp.config.env.{shared,dev}` are
  // included via `resolved.effectiveEnv`. `.env`/`.env.local` already loaded
  // into `process.env` above, so they win (they're closer to deployment).
  const childEnv = buildDevChildEnv({
    effectiveEnv: resolved.effectiveEnv,
    baseEnv: process.env,
    port,
    portAheadOfCode,
    configHttpPath,
    // `server.csp` / `server.headers`, and `server.http.cors` (#680); dev picks its own port
    securityHeadersEnv: {
      ...securityHeadersEnv(pickServerDefaults(cfg)),
      ...serverRuntimeEnv(pickServerDefaults(cfg), { listens: false }),
    },
  });

  // The server records call timings, failures and stalls in the events file, or sends them to us over IPC.
  const eventsFile = args.noEvents ? undefined : path.resolve(cwd, args.eventsFile ?? DEFAULT_EVENTS_FILE);
  childEnv['FRONTMCP_DEV_EVENTS_FILE'] = eventsFile && !options.eventsOverIpc ? eventsFile : '';
  childEnv['FRONTMCP_DEV_EVENTS_IPC'] = eventsFile && options.eventsOverIpc ? '1' : '';

  return {
    cwd,
    ...(cwd === invocationCwd ? {} : { movedFrom: invocationCwd }),
    entry,
    port,
    configHttpPath,
    ...(eventsFile ? { eventsFile } : {}),
    childEnv,
    resolved,
  };
}

/** Open the `--tunnel`; a setup problem (no ngrok, no token) is printed as its message and ends the command. */
async function openTunnelOrExit(choice: string | boolean, port: number, domain: string | undefined) {
  const { openDevTunnel } = await import('./tunnel/open-tunnel.js');
  const { TunnelSetupError } = await import('./tunnel/tunnel.js');
  try {
    return await openDevTunnel(choice === true ? true : String(choice), { port, domain });
  } catch (error) {
    if (!(error instanceof TunnelSetupError)) throw error;
    console.error(`${c('red', '[dev]')} ${error.message}`);
    process.exit(1);
  }
}

export async function runDev(opts: ParsedArgs): Promise<void> {
  // Issue #399 — `--stdio` runs the first-party watch-aware stdio bridge
  // instead of the legacy `tsx --watch + tsc --noEmit --watch` pair. The
  // bridge owns process stdin/stdout (JSON-RPC frames only), holds the
  // upstream MCP session across child restarts, and replaces the
  // third-party `mcp-remote` recipe for the dev loop.
  if (opts.stdio) {
    const { runDevBridge } = await import('./bridge/index.js');
    return runDevBridge(opts);
  }

  const { cwd, movedFrom, entry, port, configHttpPath, eventsFile, childEnv, resolved } = await resolveDevLaunch(opts);

  if (movedFrom) {
    console.log(`${c('gray', '[dev]')} project root: ${cwd} (frontmcp.config found above ${movedFrom})`);
  }
  console.log(`${c('cyan', '[dev]')} using entry: ${path.relative(cwd, entry)}`);
  if (resolved.configPath || resolved.configDir) {
    console.log(`${c('gray', '[dev]')} config: ${resolved.configPath ?? resolved.configDir}`);
  }
  let stopDiscoverWatch: (() => void) | undefined;
  if (resolved.config?.discover) {
    const { startDiscovery } = await import('../discover/run-discover.js');
    stopDiscoverWatch = await startDiscovery(cwd, resolved.config, { watch: true });
  }
  console.log(`${c('cyan', '[dev]')} listening on port: ${port}`);
  const tunnel = opts.tunnel ? await openTunnelOrExit(opts.tunnel, port, opts.tunnelDomain) : undefined;
  if (tunnel) {
    const { publicMcpUrl, tunnelEnv } = await import('./tunnel/tunnel.js');
    Object.assign(childEnv, tunnelEnv(tunnel.url, port, childEnv));
    console.log(`${c('cyan', '[dev]')} public MCP URL: ${c('bold', publicMcpUrl(tunnel.url, configHttpPath))}`);
  }
  if (configHttpPath) {
    console.log(`${c('gray', '[dev]')} MCP endpoint path: ${configHttpPath}`);
  }
  if (eventsFile) {
    if (await startEventsFile(eventsFile, (message) => console.warn(`${c('yellow', '[dev]')} ${message}`))) {
      console.log(`${c('gray', '[dev]')} events: ${path.relative(cwd, eventsFile)}`);
    } else {
      turnDevEventsOff(childEnv);
    }
  }
  console.log(
    `${c('gray', '[dev]')} starting ${c('bold', 'tsx --watch')} and ${c(
      'bold',
      'tsc --noEmit --watch',
    )} (async type-checker)`,
  );
  console.log(`${c('gray', 'hint:')} press Ctrl+C to stop`);

  // #679 — each child leads its own process group (POSIX) so a shutdown
  // signal reaches the server tsx forks, not just tsx. Children outside the
  // terminal's foreground group must not read the TTY, so the app's stdin is
  // fed from ours (tsx --watch reruns on Return).
  const treeOptions = processTreeSpawnOptions();
  const { app: appCommand, checker: checkerCommand } = devWatchCommands(cwd, entry);
  const tsxNotice = missingTsxNotice(appCommand);
  if (tsxNotice) console.warn(`${c('yellow', '[dev]')} ${tsxNotice}`);
  const app = spawnTool(appCommand, {
    stdio: [treeOptions.detached ? 'pipe' : 'inherit', 'inherit', 'inherit'],
    env: childEnv,
    ...treeOptions,
  });
  forwardStdin(app);
  const checker = spawnTool(checkerCommand, {
    stdio: [treeOptions.detached ? 'ignore' : 'inherit', 'inherit', 'inherit'],
    env: childEnv,
    ...treeOptions,
  });

  // #679 — `kill <pid>` (SIGTERM or SIGINT to this process alone) used to exit
  // 0 straight away while the server kept listening. Every shutdown path now
  // signals both process trees and waits until they are gone.
  let stopping: Promise<void> | undefined;
  const stopChildren = (signal: NodeJS.Signals): Promise<void> => {
    stopDiscoverWatch?.();
    void tunnel?.close().catch(() => undefined);
    stopping ??= Promise.all([
      stopProcessTree(checker, signal, SHUTDOWN_GRACE_MS),
      stopProcessTree(app, signal, SHUTDOWN_GRACE_MS),
    ]).then(() => undefined);
    return stopping;
  };
  const onSignal = (signal: NodeJS.Signals) => {
    if (stopping) {
      // Second signal while stopping: stop waiting.
      signalProcessTree(checker, 'SIGKILL');
      signalProcessTree(app, 'SIGKILL');
      process.exit(0);
    }
    void stopChildren(signal).then(() => process.exit(0));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  let appExitCode: number | null = 0;
  await new Promise<void>((resolve, reject) => {
    app.on('close', (code) => {
      // Capture the child's exit code so it can propagate to the parent
      // shell. SIGINT/SIGTERM yield code=null with a signalCode — treat
      // those as 0 so Ctrl+C doesn't appear as a failure.
      appExitCode = typeof code === 'number' ? code : 0;
      void stopChildren('SIGINT').then(resolve, resolve);
    });
    app.on('error', (err) => {
      void stopChildren('SIGINT').then(() => reject(err));
    });
    checker.on('error', (err) => {
      void stopChildren('SIGINT').then(() => reject(err));
    });
  });

  // Propagate the child's exit code so CI / shells see real failures
  // instead of always-success.
  if (appExitCode && appExitCode !== 0) {
    process.exit(appExitCode);
  }
}

/**
 * The `tsx --watch` server and the `tsc --noEmit --watch` type-checker that
 * `frontmcp dev` runs.
 *
 * #731 — both run as the project's own `tsx` / `typescript` bin under
 * `process.execPath`: no npm in between, and no `.cmd` shim, which a shell-less
 * spawn can no longer start on Windows (EINVAL since Node's CVE-2024-27980 fix)
 * and `shell: true` only runs with a DEP0190 warning (#381). A project without
 * them falls back to npx, resolved the same way (`tool-command.ts`). The tsc
 * fallback names the `typescript` package: `npx -y tsc` would fetch the
 * unrelated `tsc` package.
 *
 * `--conditions node` keeps Node.js module resolution for dynamic `require()`
 * calls in packages like ioredis.
 */
export function devWatchCommands(cwd: string, entry: string): { app: ToolCommand; checker: ToolCommand } {
  return {
    app: projectToolCommand({ package: 'tsx', npx: ['-y', 'tsx'] }, ['--conditions', 'node', '--watch', entry], {
      from: [cwd, __dirname],
    }),
    checker: projectToolCommand(
      { package: 'typescript', bin: 'tsc', npx: ['-y', '--package', 'typescript', 'tsc'] },
      ['--noEmit', '--pretty', '--watch'],
      { from: [cwd] },
    ),
  };
}

/** Feed our stdin to a child spawned with a piped stdin. */
function forwardStdin(child: ChildProcess): void {
  const target = child.stdin;
  if (!target) return;
  // The child closing its end (it exited) must not crash us with EPIPE.
  target.on('error', () => undefined);
  process.stdin.on('error', () => undefined);
  process.stdin.pipe(target);
}
