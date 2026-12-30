/**
 * Dev stdio bridge entry point (issue #399).
 *
 * Wires the framer (stdio in/out), state machine (buffer + reload FSM),
 * watcher (file-change source), child supervisor (user-code lifecycle),
 * and upstream client (forwarding to the child) into a single
 * long-lived process.
 *
 * Lifetime:
 *
 *   1. Resolve config, project root, entry, port and child env exactly like
 *      `frontmcp dev` (#679 — the bridge used to ignore all of them).
 *   2. Construct logger; open log file.
 *   3. Construct state machine + framer + watcher + supervisor +
 *      upstream client (transport per `--serve`).
 *   4. Spawn the first child, wait for ready, transition state to Ready.
 *   5. Forward frames in both directions. The client's `initialize` is
 *      remembered; after a restart it is replayed against the new child
 *      before buffered requests drain, so the client never re-connects.
 *      In HTTP mode the upstream also relays the notification stream of
 *      each child's session, so a Claude Code channel event reaches the client.
 *   6. SIGINT/SIGTERM → flush buffer with `dev_server_unreachable`,
 *      tear down child + watcher, exit cleanly.
 */

import type { ChildProcess } from 'node:child_process';
import * as path from 'node:path';

import {
  createBridgeStateMachine,
  createHttpUpstream,
  createPipeUpstream,
  createStdioFramer,
  listChangedNotifications,
  type BridgeLogger,
  type BridgeStateMachine,
  type JsonRpcFrame,
  type StdioFramer,
  type UpstreamClient,
} from '@frontmcp/utils';

import type { FrontMcpConfigParsed } from '../../../config/frontmcp-config.schema';
import type { ParsedArgs } from '../../../core/args';
import { missingTsxNotice } from '../../../shared/tool-command';
import { resolveDevLaunch } from '../dev';
import { createDevEventsWriter, startEventsFile, turnDevEventsOff, type DevEventsWriter } from '../dev-events-file';
import {
  createChildSupervisor,
  resolveChildCommand,
  resolveProjectTsxLoader,
  sdkPredatesReadySentinel,
  type ChildReadyInfo,
  type ChildSupervisor,
  type SupervisorMode,
} from './child-supervisor';
import { createBridgeLogger } from './log';
import { createDevWatcher } from './watcher';

interface RuntimeBridgeOptions {
  mode: SupervisorMode;
  bufferSize: number;
  reloadDeadlineMs: number;
  logFile: string;
}

const DEFAULT_LOG_FILE = path.join('.frontmcp', 'dev.log');

function normalizeOptions(opts: ParsedArgs): RuntimeBridgeOptions {
  const mode: SupervisorMode = opts.serve ? 'pipe' : 'http';
  const bufferSize = typeof opts.bufferSize === 'number' && opts.bufferSize > 0 ? opts.bufferSize : 8;
  const reloadDeadlineMs =
    typeof opts.reloadDeadlineMs === 'number' && opts.reloadDeadlineMs > 0 ? opts.reloadDeadlineMs : 30_000;
  const logFile = typeof opts.logFile === 'string' && opts.logFile.length > 0 ? opts.logFile : DEFAULT_LOG_FILE;
  return { mode, bufferSize, reloadDeadlineMs, logFile };
}

/** `''` / `'mcp'` / `'/mcp/'` → `/` / `/mcp` / `/mcp` — the path the SDK mounts. */
export function mcpPathOf(entryPath: string | undefined): string {
  // eslint-disable-next-line regexp/no-super-linear-move -- the entry path is a short value from the developer's own command line or config
  const trimmed = (entryPath ?? '').replace(/^\/+|\/+$/g, '');
  return trimmed ? `/${trimmed}` : '/';
}

/**
 * File-based discovery for the bridge: the generated file is synced now (notices on stderr, since stdout carries
 * JSON-RPC), `sync` regenerates it before a restart, one run at a time so an older listing never overwrites a newer
 * one, and `outFile` is left out of the watcher so the bridge's own write does not restart the child a second time.
 */
export async function bridgeDiscovery(
  projectRoot: string,
  config: Pick<FrontMcpConfigParsed, 'discover'> | undefined,
): Promise<{ outFile?: string; sync: (log: (message: string) => void) => Promise<void> }> {
  if (!config?.discover) return { sync: async () => undefined };
  const { syncDiscoveredForConfig } = await import('../../discover/run-discover.js');
  const { discoverSettings } = await import('../../discover/discover.js');
  await syncDiscoveredForConfig(projectRoot, config, (message) => process.stderr.write(`${message}\n`));
  let running: Promise<void> = Promise.resolve();
  return {
    outFile: path.resolve(projectRoot, discoverSettings(config.discover).out),
    sync: (log) =>
      (running = running.catch(() => undefined).then(() => syncDiscoveredForConfig(projectRoot, config, log))),
  };
}

export async function runDevBridge(opts: ParsedArgs): Promise<void> {
  const runtime = normalizeOptions(opts);
  // stdout carries JSON-RPC frames only: port notices go to stderr.
  const launch = await resolveDevLaunch(opts, {
    autoPortWhenUnset: true,
    listens: runtime.mode === 'http',
    log: (msg) => process.stderr.write(`${msg}\n`),
    eventsOverIpc: runtime.mode === 'pipe',
  });
  // A relative --log-file was made absolute by resolveDevLaunch when the
  // command moved to the project root.
  const logFile =
    typeof opts.logFile === 'string' && opts.logFile.length > 0 && launch.movedFrom
      ? path.resolve(launch.movedFrom, opts.logFile)
      : runtime.logFile;
  // Fail fast (on stderr, before taking over stdio) when the entry cannot run
  // in this mode — e.g. `--serve` without tsx.
  const childCommand = resolveChildCommand(launch.entry, runtime.mode, () => resolveProjectTsxLoader(launch.cwd));
  const tsxNotice = missingTsxNotice(childCommand);
  if (tsxNotice) process.stderr.write(`[dev] ${tsxNotice}\n`);

  // A new file in a discovered folder must be in the generated imports before the child (re)starts.
  const discovery = await bridgeDiscovery(launch.cwd, launch.resolved.config);

  const log = await createBridgeLogger({ filePath: logFile });
  let devEvents: DevEventsWriter | undefined;
  if (launch.eventsFile) {
    if (await startEventsFile(launch.eventsFile, (message) => log.warn('dev-events-off', { reason: message }))) {
      if (runtime.mode === 'pipe') devEvents = createDevEventsWriter(launch.eventsFile, log);
    } else {
      turnDevEventsOff(launch.childEnv);
    }
  }
  log.info('bridge-start', {
    entry: launch.entry,
    cwd: launch.cwd,
    mode: runtime.mode,
    port: runtime.mode === 'http' ? launch.port : null,
    bufferSize: runtime.bufferSize,
    reloadDeadlineMs: runtime.reloadDeadlineMs,
  });

  // The client's handshake, replayed on every restarted child.
  let clientInitialize: JsonRpcFrame | undefined;
  let clientInitialized = false;

  // Only `upstream` is reassigned during runtime (on every child restart).
  // The rest are constructed exactly once below and referenced through
  // closures that fire after all bindings exist.
  let upstream: UpstreamClient | undefined;
  // The restarted child's upstream while the client's handshake is replayed on it: shutdown closes it.
  let replaying: UpstreamClient | undefined;

  function buildUpstreamForChild(child: ChildProcess, info: ChildReadyInfo): UpstreamClient {
    if (runtime.mode === 'http' && info.socketPath) {
      const message = `the server listens on the Unix socket ${info.socketPath} (http.socketPath), which the HTTP loopback cannot reach; run \`frontmcp dev --stdio --serve\` to talk to it over a stdio pipe instead`;
      process.stderr.write(`[frontmcp dev] ${message}\n`);
      throw new Error(message);
    }
    if (runtime.mode === 'http') {
      // The child reports where it serves (a decorator may hard-code the port
      // or path); fall back to what we told it.
      const url = `http://127.0.0.1:${info.port ?? launch.port}${info.path ?? mcpPathOf(launch.configHttpPath)}`;
      log.info('upstream-url', { url });
      return createHttpUpstream({
        url,
        log,
        onFrame: (frame: JsonRpcFrame) => fsm.relayUpstream(frame),
        claudeCodeChannels: true,
      });
    }
    return createPipeUpstream({
      child,
      log,
      onFrame: (frame: JsonRpcFrame) => fsm.relayUpstream(frame),
      onDevEvents: (events) => devEvents?.write(events),
    });
  }

  // Teardown needs the supervisor + watcher, which are built after the framer.
  // If stdin closes while the first child is still booting, shutdown is
  // deferred until `teardownReady` flips.
  let stdinClosed = false;
  let teardownReady = false;
  let stopping = false;

  // ─── construct framer + FSM. Closures bind to each other by reference,
  // so referencing `fsm`/`framer` inside a callback executed at runtime
  // is safe even though `framer` is declared first textually. ───
  const framer = createStdioFramer({
    input: process.stdin,
    output: process.stdout,
    log,
    onFrame: (frame) => fsm.enqueue(frame),
    // The MCP client closed our stdin (or died): nothing can talk to us any
    // more, so tear the child down instead of leaving it orphaned.
    onClose: () => {
      stdinClosed = true;
      if (teardownReady) void shutdown('stdin-closed');
    },
  });

  const fsm = createBridgeStateMachine({
    log,
    bufferSize: runtime.bufferSize,
    reloadDeadlineMs: runtime.reloadDeadlineMs,
    respond: (frame) => framer.write(frame),
    forward: async (frame) => {
      if (frame.method === 'initialize' && frame.id !== undefined && frame.id !== null) {
        clientInitialize = frame;
        clientInitialized = false;
      } else if (frame.method === 'notifications/initialized') {
        clientInitialized = true;
      }
      if (!upstream) {
        log.warn('forward-without-upstream', { method: frame.method });
        return;
      }
      await upstream.send(frame);
    },
  });

  framer.start();

  // ─── supervisor → boots first child, then attaches upstream ───
  const supervisor: ChildSupervisor = createChildSupervisor({
    mode: runtime.mode,
    entry: launch.entry,
    log,
    env: launch.childEnv,
    port: runtime.mode === 'http' ? launch.port : undefined,
    acceptPortProbe: sdkPredatesReadySentinel(path.dirname(path.resolve(launch.cwd, launch.entry))),
    resolveTsxLoader: () => resolveProjectTsxLoader(launch.cwd),
    onReady: async (child, info) => {
      // Close any previous upstream (reload path). A rejection here MUST
      // NOT block re-binding — the child is up and ready, and leaving the
      // bridge without an upstream would strand every subsequent RPC.
      try {
        await upstream?.close();
      } catch (err) {
        log.error('upstream-stop-error', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      const next = buildUpstreamForChild(child, info);
      // The client's handshake went to an earlier child: this one knows
      // nothing of it. Replay it first, so buffered requests land in an
      // initialized session.
      if (clientInitialize) {
        replaying = next;
        try {
          if (stopping) throw new Error('the dev bridge is shutting down');
          const result = await next.reinitialize(clientInitialize, clientInitialized);
          log.info('client-handshake-replayed');
          // The new code may expose different tools/resources/prompts.
          for (const notification of listChangedNotifications(result)) await framer.write(notification);
          if (stopping) throw new Error('the dev bridge is shutting down');
        } catch (err) {
          log.error('client-handshake-replay-failed', { error: err instanceof Error ? err.message : String(err) });
          // Without the client's session every drained request would fail: fail this launch.
          await next.close().catch(() => undefined);
          throw err;
        } finally {
          replaying = undefined;
        }
      }
      upstream = next;
      fsm.onChildReady();
    },
    onExit: (reason) => {
      // Don't drop the close() promise — an in-flight HTTP request or SSE
      // body read can reject (e.g. AbortError when we abort it ourselves),
      // and an unhandled rejection here would crash the bridge on the
      // next tick. Hand the rejection to the logger; the child is dead
      // either way so we always proceed to onChildExit.
      const closingUpstream = upstream;
      upstream = undefined;
      void closingUpstream?.close().catch((err: unknown) => {
        log.error('upstream-stop-error', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
      fsm.onChildExit(reason);
    },
  });

  fsm.onBootStart();

  try {
    await supervisor.start();
  } catch (err) {
    log.error('initial-boot-failed', { error: (err as Error).message });
    fsm.onReloadDeadline({ error: (err as Error).message });
    // Stay running so the watcher can retry once the user fixes the source.
  }

  // ─── watcher → restart on file change ───
  // Watch the project root, not just the entry's directory: shared
  // helpers, `frontmcp.config.ts`, and `tsconfig.json` all live above
  // `src/main.ts` and must trigger a reload too. The recursive watcher
  // already debounces and filters via `shouldIgnore` so the wider scope
  // doesn't generate spurious reloads.
  const watcher = createDevWatcher({
    rootDir: launch.cwd,
    log,
    ignorePaths: discovery.outFile ? [discovery.outFile] : [],
    // One restart at a time; changes seen before a queued restart begins are covered by it.
    onChange: (trigger) => {
      fsm.onWatcherEvent(trigger);
      if (restartQueued) return;
      restartQueued = true;
      restarting = restarting.then(async () => {
        restartQueued = false;
        try {
          await discovery.sync((message) => log.info('discover', { message }));
        } catch (err) {
          log.warn('discover-failed', { error: (err as Error).message });
        }
        if (stopping) return;
        try {
          await supervisor.restart();
        } catch (err) {
          log.error('restart-failed', { error: (err as Error).message });
        }
      });
    },
  });
  let restarting: Promise<void> = Promise.resolve();
  let restartQueued = false;
  watcher.start();

  // ─── teardown wiring ───
  let resolveStopped: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });
  async function shutdown(signal: NodeJS.Signals | 'stdin-closed'): Promise<void> {
    if (stopping) return;
    stopping = true;
    log.info('bridge-stop', { signal });
    // From here a write to a client that stopped reading settles at once instead of waiting for drain.
    framer.stop();
    try {
      await fsm.stop();
    } catch (err) {
      log.error('fsm-stop-error', { error: (err as Error).message });
    }
    try {
      watcher.stop();
    } catch (err) {
      log.error('watcher-stop-error', { error: (err as Error).message });
    }
    await replaying?.close().catch(() => undefined);
    try {
      await upstream?.close();
    } catch (err) {
      log.error('upstream-stop-error', { error: (err as Error).message });
    }
    // Stopping the child first ends a restart that waits on its readiness; a restart not yet spawned no longer spawns.
    try {
      await supervisor.stop();
    } catch (err) {
      log.error('supervisor-stop-error', { error: (err as Error).message });
    }
    await restarting;
    await devEvents?.flush();
    await log.close();
    resolveStopped();
  }

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  teardownReady = true;
  if (stdinClosed) void shutdown('stdin-closed');

  // The bridge is long-lived: resolve only once it has shut down (signal or
  // stdin closed). Returning earlier lets the CLI entry point exit the
  // process straight away and orphan the dev server child.
  await stopped;
}

export { type BridgeLogger, type BridgeStateMachine, type ChildSupervisor, type StdioFramer, type UpstreamClient };
