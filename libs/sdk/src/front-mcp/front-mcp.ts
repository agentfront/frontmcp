import type { RequestListener } from 'node:http';

import { StdioServerTransport } from '@frontmcp/protocol';
import {
  getEnv,
  getEnvFlag,
  getRuntimeContext,
  isEdgeRuntime,
  runCancellable,
  setWorkerBindings,
  startSharedWork,
} from '@frontmcp/utils';

import { type BackgroundRunHost } from '../background-run/background-run.types';
import { channelCapabilitiesOf } from '../channel/channel.utils';
import type { ServerClock } from '../clock/server-clock';
import { serverClockOf, setServerClock } from '../clock/server-clock.flag';
import {
  FrontMcpLogger,
  FrontMcpServer,
  getDecoratorConfig,
  loggingOptionsSchema,
  parseFrontMcpConfigLite,
  type FrontMcpConfigInput,
  type FrontMcpConfigType,
  type FrontMcpInterface,
  type ScopeEntry,
} from '../common';
import { withoutCheckedStores, withoutStores } from '../common/metadata/front-mcp-stores';
import { parseSetConfigKeys } from '../common/metadata/set-config-keys.parse';
import { type SqliteOptionsInput } from '../common/types/options/sqlite/schema';
import { authInfoFromAuthorization } from '../common/utils/auth-info.utils';
import { leaveRequest } from '../context/frontmcp-context-storage';
import { DirectMcpServerImpl, type DirectMcpServer, type DirectServerOptions } from '../direct';
import {
  ContainerDisposedError,
  describeConfigIssues,
  HttpHostFeatureError,
  InternalMcpError,
  ScopeConfigurationError,
  ServerNotFoundError,
} from '../errors';
import type { HealthService } from '../health';
import type { FileLogTransportInstance } from '../logger/instances/instance.file-logger';
import LoggerRegistry from '../logger/logger.registry';
import type { MetricsService } from '../metrics';
import type { ChangeHubHost } from '../notification/change-hub';
import type { SessionMessageSender } from '../notification/session-messages';
import { serverProvidersOn } from '../provider/borrow-providers';
import { containerHandleOf, type ContainerHandle } from '../provider/container-handle';
import ProviderRegistry from '../provider/provider.registry';
import { assertSharedServerProviders, splitServerProviders } from '../provider/server-providers';
import { ServerReadinessProbes } from '../provider/server-readiness-probes';
import { type ServerLifetime } from '../scope/memory-state';
import { Scope } from '../scope/scope.instance';
import { ScopeRegistry } from '../scope/scope.registry';
import { type FrontMcpServerInstance } from '../server/server.instance';
import type { SharedServerOptions } from '../shared/shared-server.options';
import { composeCallerInstructions } from '../skill/skill-instructions.helper';
import { computeTaskCapabilities } from '../task/task-scope.helper';
import { newInProcessSessionId } from '../transport/in-process-session-id';
import { createMcpServer } from '../transport/mcp-server.factory';
import type { FetchHandlerCtx, WebFetchHandler, WebFetchSessionRouter } from '../transport/web-fetch-handler';
import { setBackgroundRunHost } from './background-run-host.flag';
import { setChangeHubHost } from './change-hub.flag';
import { detachedJobRunId, markEntryServer } from './detached-job.flag';
import { markDirectOnly } from './direct-only.flag';
import { endProcess, FINISHED_PROCESS_END_MS } from './end-process';
import { createMcpGlobalProviders } from './front-mcp.providers';
import { markManifestMode } from './manifest-mode.flag';
import { setSessionMessageSender } from './session-message-sender.flag';
import {
  checkNodeSessionSecret,
  checkSessionSecret,
  MISSING_SESSION_SECRET_WARNING,
  missingSessionSecretProbe,
} from './session-secret.check';
import {
  DEFAULT_SHUTDOWN_DEADLINE_MS,
  exitOnShutdownSignals,
  STDIO_DRAIN_MS,
  STDIO_SHUTDOWN_DEADLINE_MS,
} from './shutdown-signals';
import { redirectConsoleToStderr } from './stdio-console';

/**
 * A `@FrontMcp`-decorated server class, or the raw config object it wraps.
 * Entry points that accept either resolve a class to its stored config via
 * {@link resolveConfigInput}.
 */
export type ConfigOrServerClass = FrontMcpConfigInput | (abstract new (...args: never[]) => unknown);

/** What a host adds to the server it serves with {@link FrontMcpInstance.createFetchHandler}. */
export interface FetchHandlerHostOptions {
  sessionRouter?: WebFetchSessionRouter;
  keepsSessions?: boolean;
  clock?: ServerClock;
  backgroundRuns?: BackgroundRunHost;
  changeHub?: ChangeHubHost;
  notice?: string;
}

/** What a host adds to a server it builds with {@link FrontMcpInstance.createForGraph} and serves itself. */
export interface GraphHostOptions extends Pick<FetchHandlerHostOptions, 'clock' | 'backgroundRuns' | 'changeHub'> {
  sessionMessages?: SessionMessageSender;
}

/**
 * A `@FrontMcp`-decorated server class. Entry points take it in an overload of its own, before the one for the
 * config object, so `Parameters<typeof FrontMcpInstance.createDirect>[0]` stays the config type.
 */
type ServerClass = abstract new (...args: never[]) => unknown;

/** A Node request listener whose `close()` shuts its server down, as `shutdown()` does. */
export type FrontMcpRequestListener = RequestListener & { close(): Promise<void> };

/**
 * Tracks whether a stdio server has already connected in this process. stdio
 * owns the single stdin/stdout pair, so only one connection can exist — a
 * second `runStdio()` (e.g. the `@FrontMcp` decorator auto-serving plus an
 * explicit call) is ignored rather than corrupting the JSON-RPC stream by
 * attaching a second transport to stdin.
 */
let stdioServing = false;

/**
 * Normalize an argument that may be either a raw FrontMCP config object or a
 * `@FrontMcp`-decorated class. Mirrors `connect()` so every entry point accepts
 * the same inputs (#450). A class is resolved to the config the decorator
 * stored under its reflect-metadata key.
 *
 * @param entryPoint The entry point called, named in the error for a class without the decorator.
 */
function resolveConfigInput<T extends object = FrontMcpConfigInput>(
  optionsOrClass: T | ServerClass,
  entryPoint = 'runStdio()',
): T {
  if (typeof optionsOrClass === 'function') {
    const stored = getDecoratorConfig(optionsOrClass);
    // `getDecoratorConfig` returns the decorator's already-parsed metadata
    // (schema output), which is a valid input to `frontMcpMetadataSchema.parse`
    // — the same round-trip `bootstrap()` relies on. The cast bridges the
    // output→input shape; callers re-parse it, so it is safe.
    if (stored) return stored as unknown as T;
    throw new InternalMcpError(
      `${entryPoint} received a class without @FrontMcp() metadata. Pass a ` +
        '@FrontMcp-decorated class, or the same config object you pass to @FrontMcp().',
    );
  }
  return optionsOrClass;
}

/** Set while a build loads the entry only to read its metadata (`frontmcp build`, `skills install --from-entry`). */
function isSchemaExtraction(): boolean {
  return getEnvFlag('FRONTMCP_SCHEMA_EXTRACT');
}

/** The `~/.frontmcp/logs/` file transport, which only the Node entry points use. */
async function loadFileLogTransport(): Promise<typeof FileLogTransportInstance> {
  return (await import('../logger/instances/instance.file-logger.js')).FileLogTransportInstance;
}

/**
 * A CLI-mode config: console only with `FRONTMCP_CLI_VERBOSE=1`, and the `~/.frontmcp/logs/` file with `fileLog`.
 * Without a `logging` option the lines are written as with `logging: {}`: at `FRONTMCP_LOG_LEVEL`, or `info`.
 */
async function parseCliConfig(
  options: FrontMcpConfigInput | FrontMcpConfigType,
  { fileLog }: { fileLog: boolean },
): Promise<FrontMcpConfigType> {
  const parsedConfig = parseFrontMcpConfigLite(options);
  const fileLogTransport = fileLog ? await loadFileLogTransport() : undefined;
  (parsedConfig as Record<string, unknown>)['__cliMode'] = true;
  const verbose = process.env['FRONTMCP_CLI_VERBOSE'] === '1';
  if (parsedConfig.logging) {
    parsedConfig.logging.enableConsole = verbose;
    const transports = parsedConfig.logging.transports ?? [];
    if (fileLogTransport && !transports.includes(fileLogTransport)) {
      transports.push(fileLogTransport);
    }
    parsedConfig.logging.transports = transports;
  } else {
    // No `logging` option is `logging: {}`: the schema's defaults, without which the logger has no level
    (parsedConfig as Record<string, unknown>)['logging'] = {
      ...loggingOptionsSchema.parse({}),
      enableConsole: verbose,
      transports: fileLogTransport ? [fileLogTransport] : [],
    };
  }
  return parsedConfig;
}

/** `http.userContent` is a listener of its own, which only a Node HTTP server opens. */
export function warnUserContentIgnored(
  log: FrontMcpLogger | undefined,
  http: { userContent?: unknown } | undefined,
  entry: string,
): void {
  if (!http?.userContent) return;
  log?.warn(
    `http.userContent is ignored: ${entry} opens no listener of its own. ` +
      'Only a Node HTTP server (bootstrap, runUnixSocket) serves it.',
  );
}

/**
 * A detached job runner runs the server's entry again: it runs its one run instead of serving, then exits. It never
 * resolves, as what the entry does after the start of its server is not for a runner.
 */
async function exitAfterDetachedRun(config: FrontMcpConfigInput | FrontMcpConfigType, runId: string): Promise<never> {
  const { runDetachedJob } = await import('../job/runner/detached-job.worker.js');
  const code = await runDetachedJob(config, runId);
  endProcess(code, FINISHED_PROCESS_END_MS);
  // Node ends an entry that still awaits at its top level with code 13
  process.once('exit', () => (process.exitCode = code));
  return new Promise<never>(() => undefined);
}

export class FrontMcpInstance implements FrontMcpInterface {
  config: FrontMcpConfigType;
  readonly ready: Promise<void>;

  private logger: LoggerRegistry;
  private providers: ProviderRegistry;
  private scopes: ScopeRegistry;
  /** The server's providers shared by every scope (`@FrontMcp({ providers })`), built once before them. */
  private serverProviders?: ProviderRegistry;
  private log?: FrontMcpLogger;
  private shutdownPromise?: Promise<void>;
  private failedStartRelease?: Promise<void>;
  /** The start itself, before a failure is released: shutdown waits for it, since `ready` waits for shutdown. */
  private readonly initialization: Promise<void>;

  constructor(config: FrontMcpConfigType) {
    this.config = config;
    // The server serves every caller: a call that builds it, readies it or shuts it down does so outside its request
    this.initialization = startSharedWork(() => this.initialize());
    this.ready = this.initialization.catch((error: unknown) => this.releaseFailedStart(error));
  }

  /**
   * Shut down what a failed start built, for at most the signal path's deadline, then fail with its error. A host that
   * serves an instance from `createForGraph()` calls it when a step of its own start fails.
   */
  async releaseFailedStart(error: unknown): Promise<never> {
    this.failedStartRelease ??= this.releaseWithin(DEFAULT_SHUTDOWN_DEADLINE_MS);
    await this.failedStartRelease;
    throw error;
  }

  /** Shut down what a failed start built, waiting at most `deadlineMs` for it. */
  private async releaseWithin(deadlineMs: number): Promise<void> {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const outlasted = new Promise<boolean>((resolve) => {
      deadline = setTimeout(() => resolve(true), deadlineMs);
    });
    const released = this.shutdown().then(
      () => false,
      () => false,
    );
    if (await Promise.race([released, outlasted])) {
      this.log?.error(`Releasing a server that failed to start did not finish within ${deadlineMs} ms`);
    }
    clearTimeout(deadline);
  }

  async initialize(): Promise<void> {
    // A server on a container shares its lifecycle bookkeeping, and uses the instances it built
    const container = containerHandleOf(this.config.container);
    if (container?.disposed) throw new ContainerDisposedError();
    this.providers = new ProviderRegistry([...createMcpGlobalProviders(this.config)], undefined, {
      shutdownHookTimeoutMs: this.config.lifecycle?.shutdownHookTimeoutMs,
      ...(container ? { sharedLifecycles: container.lifecycles, container } : {}),
    });
    await this.providers.ready;

    this.logger = new LoggerRegistry(this.providers);
    await this.logger.ready;

    this.log = this.providers.get(FrontMcpLogger);
    const log = this.log;
    const server = this.providers.get(FrontMcpServer) as Partial<FrontMcpServerInstance> | undefined;
    if (log) server?.setLogger?.({ warn: (message) => log.warn(message), info: (message) => log.info(message) });
    const name = this.config.info?.name;
    const version = this.config.info?.version;
    const tag = [name, version].filter(Boolean).join(' v');
    this.log?.info(`Initializing FrontMCP${tag ? ` "${tag}"` : ''}...`);

    await this.buildServerProviders(container);
    this.scopes = new ScopeRegistry(this.providers, this.serverProviders);
    await this.scopes.ready;
  }

  /**
   * The server's providers (`@FrontMcp({ providers })`), built once before any scope, so every endpoint (the root,
   * each `standalone` app, each app of `splitByApp`) uses one instance: their `onBootstrap()` runs here, once. Those
   * marked `perEndpoint: true`, and those built per request, are left to each scope. A shared provider that injects
   * what each scope builds for itself is refused before anything is built.
   */
  private async buildServerProviders(container: ContainerHandle | undefined): Promise<void> {
    const declared = serverProvidersOn(this.config.providers ?? [], container);
    const { shared, perEndpoint } = splitServerProviders(declared, Scope.frameworkTokens);
    assertSharedServerProviders(shared, perEndpoint, Scope.ownTokens);
    // Kept before it is ready, so a start that fails here still shuts down the providers it bootstrapped
    const readinessProbes = { provide: ServerReadinessProbes, useValue: new ServerReadinessProbes() };
    this.serverProviders = new ProviderRegistry([readinessProbes, ...shared], this.providers);
    await this.serverProviders.ready;
  }

  start(): Promise<void> {
    return startSharedWork(() => this.runStart());
  }

  private async runStart(): Promise<void> {
    this.log?.info('Starting FrontMCP server...');
    const server = this.providers.get(FrontMcpServer);
    if (!server) {
      throw new ServerNotFoundError();
    }

    // Wire health service from the first scope (if available)
    await this.wireHealthService(server);

    this.wireClientIpCheck(server);

    // Wire metrics service when configured (issue #397). Off by default.
    await this.wireMetricsService(server);

    // Loaded when a listener starts, so a server that never listens (a page) does not bundle it.
    (await import('./server-address.check.js')).checkServerAddress(server, this.getScopes());
    await server.start();

    // Emit server-started lifecycle event to all scopes
    for (const scope of this.getScopes()) {
      await scope.emitServerStarted();
    }
    await this.emitProvidersReady();

    // Issue #399 — dev bridge bootstrap sentinel. When `frontmcp dev
    // --stdio` spawns this process, it sets FRONTMCP_DEV_BOOTSTRAP_SENTINEL=1
    // and watches stderr for this line to decide "the child is ready, drain
    // the buffered RPCs." Written to stderr because stdout is reserved for
    // JSON-RPC frames in stdio mode. #679 — the line carries the port and MCP
    // path this server actually listens on: `@FrontMcp({ http })` can
    // hard-code either, and the bridge must not guess.
    if (getEnv('FRONTMCP_DEV_BOOTSTRAP_SENTINEL') === '1') {
      process.stderr.write(`__FRONTMCP_BOOTSTRAP_COMPLETE__ ${JSON.stringify(this.devListenerInfo(server))}\n`);
    }
  }

  /** Start, or shut down what was built when the start fails (a refused socket, a port in use), then rethrow. */
  private async startOrRelease(): Promise<void> {
    try {
      await this.start();
    } catch (error) {
      return this.releaseFailedStart(error);
    }
  }

  /** A production server that keeps sessions and starts without `MCP_SESSION_SECRET` says so, and on `/readyz`. */
  private reportMissingSessionSecret(): void {
    this.log?.warn(MISSING_SESSION_SECRET_WARNING);
    for (const scope of this.getScopes()) scope.registerHealthProbe(missingSessionSecretProbe);
  }

  /** A production server reports the state it keeps in memory (#1624); a refusal shuts down what was built. */
  private async reportInMemoryState(lifetime: ServerLifetime): Promise<void> {
    try {
      const { reportInMemoryState } = await import('../scope/memory-state.js');
      await reportInMemoryState(this.getScopes() as Scope[], this.config, this.log, lifetime);
    } catch (error) {
      return this.releaseFailedStart(error);
    }
  }

  /** Where this server serves MCP, as reported to the `frontmcp dev --stdio` bridge. */
  private devListenerInfo(server: FrontMcpServer): { port?: number; socketPath?: string; path: string } {
    const http = (server as Partial<FrontMcpServerInstance>).config;
    const path = this.getPrimaryScope()?.fullPath || '/';
    if (http?.socketPath) return { socketPath: http.socketPath, path };
    return typeof http?.port === 'number' ? { port: http.port, path } : { path };
  }

  /**
   * Get the configuration used to create this FrontMCP instance.
   */
  getConfig(): FrontMcpConfigType {
    return this.config;
  }

  /**
   * Get all initialized scope instances.
   * Useful for graph visualization and introspection.
   */
  getScopes(): ScopeEntry[] {
    return this.scopes.getScopes();
  }

  /** Run every provider's `onReady()`, once; a host built from `createForGraph()` calls it when it starts serving. */
  emitProvidersReady(): Promise<void> {
    return startSharedWork(() => this.runReadyHooks());
  }

  private async runReadyHooks(): Promise<void> {
    // The shared server providers first, once, then each scope's (its apps', plugins' and agents')
    if (this.serverProviders && this.log) await this.serverProviders.runReadyHooks(this.log);
    for (const scope of this.getScopes() as Scope[]) {
      await scope.providers.runReadyHooks(scope.logger);
    }
    // A container disposed while its providers were readied for this server is refused, as one disposed before it
    if (containerHandleOf(this.config.container)?.disposed) throw new ContainerDisposedError();
    serverClockOf(this.config)?.startServing(this.getScopes());
  }

  /**
   * Shut the server down gracefully (#712): stop accepting connections, shut every scope down
   * (HA heartbeat, session relay, Redis, channels) so other nodes take its sessions over at once,
   * let requests in flight finish, then dispose every scope. Every step runs even when one fails;
   * the returned promise then rejects. Safe to call more than once.
   * `bootstrap()` runs it on SIGTERM and SIGINT; call it yourself to manage signals.
   */
  shutdown(): Promise<void> {
    this.shutdownPromise ??= startSharedWork(() => this.runShutdown());
    return this.shutdownPromise;
  }

  private async runShutdown(): Promise<void> {
    await this.initialization.catch(() => undefined);
    const scopes = (this.scopes?.getScopes() ?? []) as Scope[];
    const failures: unknown[] = [];
    const serverStopped = this.providers?.get(FrontMcpServer)?.stop();
    for (const scope of scopes) {
      await this.bestEffort('scope shutdown', () => scope.shutdown(), failures);
    }
    await this.bestEffort('server stop', () => serverStopped, failures);
    for (const scope of scopes) {
      await this.bestEffort('scope dispose', () => scope.dispose(), failures);
    }
    // The shared server providers shut down once, after every scope has stopped
    await this.bestEffort('server providers shutdown', () => this.shutdownServerProviders(), failures);
    await this.bestEffort('log transports close', () => this.logger?.close(), failures);
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, `Graceful shutdown: ${failures.length} steps failed`);
  }

  /**
   * Dispose every scope, then shut the server's shared providers and log sinks down: what an in-process server
   * (`connect()`) does once its last client is gone. Each runs once, whichever path asks first. The providers shut down
   * even when a scope fails to dispose; the first such failure is thrown afterwards.
   *
   * @internal
   */
  async disposeScopes(): Promise<void> {
    const disposed = await Promise.allSettled(
      (this.scopes?.getScopes() ?? []).map((scope) => (scope as Scope).dispose()),
    );
    try {
      await this.shutdownServerProviders();
    } finally {
      await this.logger?.close();
    }
    const failed = disposed.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  /** Run the shared server providers' `onShutdown()` (after every scope's), then release them; once. */
  private async shutdownServerProviders(): Promise<void> {
    const serverProviders = this.serverProviders;
    if (!serverProviders) return;
    if (this.log) await serverProviders.runShutdownHooks(this.log);
    serverProviders.dispose();
  }

  private async bestEffort(step: string, run: () => Promise<void> | undefined, failures: unknown[]): Promise<void> {
    try {
      await run();
    } catch (error) {
      failures.push(error);
      this.log?.error(`Graceful shutdown: ${step} failed`, error as Error);
    }
  }

  /**
   * The scope that holds the server's own apps, which `createDirect`, `createFetchHandler`,
   * `runStdio` and `connect()` serve. Not simply the first scope: a `standalone` app such as
   * `DashboardApp` gets a scope of its own, created first. See `ScopeRegistry.getPrimaryScope`.
   */
  getPrimaryScope(): ScopeEntry | undefined {
    return this.scopes.getPrimaryScope();
  }

  /**
   * The endpoint an app has of its own, the one the Node server serves at `<entryPath>/<app>`: each app's with
   * `splitByApp`, a `standalone` app's otherwise. `createDirect()` and `connect()` serve it when given `{ app }`.
   *
   * @throws ScopeConfigurationError when no endpoint serves that app on its own
   */
  getAppScope(app: string): ScopeEntry {
    const appScopes = this.getScopes().filter((scope) => scope.routeBase !== '');
    const scope = appScopes.find((candidate) => candidate.id === app);
    if (scope) return scope;
    const known = appScopes.map((candidate) => `"${candidate.id}"`).join(', ') || 'none';
    throw new ScopeConfigurationError(
      `No endpoint serves app "${app}" on its own. Apps with an endpoint of their own (splitByApp or standalone): ${known}`,
    );
  }

  /**
   * Wire the health service from the first scope into the server instance.
   * Called before server.start() or server.prepare() to register health routes.
   */
  private async wireHealthService(server: FrontMcpServer): Promise<void> {
    const serverInstance = server as FrontMcpServerInstance;
    if (typeof serverInstance.setHealthService !== 'function') return;

    const healthConfig = this.config.health ?? {};
    const scopes = this.getScopes() as Scope[];

    // Collect health services from all scopes (split-by-app can produce multiple)
    const scopeServices = scopes.map((s) => s.healthService).filter((hs): hs is HealthService => hs !== undefined);

    if (scopeServices.length === 1) {
      serverInstance.setHealthService(scopeServices[0], healthConfig);
    } else if (scopeServices.length > 1) {
      // Aggregate: create a composite service that merges probes from all scopes
      const { HealthService } = await import('../health/index.js');
      const composite = new HealthService(healthConfig, this.config.info);
      for (const scopeService of scopeServices) {
        composite.registerProbeSource(() => scopeService.getProbes());
      }
      // Use the primary scope's catalog view (catalog is scope-level; probes are aggregated)
      const primaryScope = this.getPrimaryScope() as Scope | undefined;
      if (primaryScope) {
        composite.setScopeView(primaryScope);
      }
      serverInstance.setHealthService(composite, healthConfig);
    } else {
      // No health service (disabled or CLI mode) — still pass config so
      // server.prepare() can check enabled=false and skip legacy fallback
      serverInstance.setHealthConfig(healthConfig);
    }
  }

  /** Give the server's own routes (`/metrics`, the user-content listener) the primary scope's `throttle.ipFilter`. */
  private wireClientIpCheck(server: FrontMcpServer): void {
    const serverInstance = server as FrontMcpServerInstance;
    const scope = this.getPrimaryScope();
    if (typeof serverInstance.setClientIpCheck !== 'function' || !scope) return;
    serverInstance.setClientIpCheck((request, response) =>
      scope.runFlow('http:ip-filter', {
        request: request as unknown as Record<string, unknown>,
        response: response as unknown as Record<string, unknown>,
      }),
    );
  }

  /**
   * Wire the `/metrics` service into the server instance (issue #397).
   *
   * Off by default — `metrics.enabled` must be set to `true` explicitly.
   * The `MetricsService` is instantiated here (not in scope construction)
   * because the endpoint is server-wide, not per-app — counters and process
   * stats are process-global.
   */
  private async wireMetricsService(server: FrontMcpServer): Promise<void> {
    const serverInstance = server as FrontMcpServerInstance;
    if (typeof serverInstance.setMetricsService !== 'function') return;

    const metricsConfig = this.config.metrics;
    const service = await this.createMetricsService();
    if (!metricsConfig || !service) {
      serverInstance.setMetricsConfig(metricsConfig ?? {});
      return;
    }
    serverInstance.setMetricsService(service, metricsConfig);
  }

  /**
   * The `/metrics` service when `metrics.enabled: true`, `undefined` otherwise.
   * Shared by the Express host (`wireMetricsService`), `createFetchHandler()` and
   * `createEdgeMcp()`, so they serve the endpoint from the same config.
   */
  async createMetricsService(): Promise<MetricsService | undefined> {
    const metricsConfig = this.config.metrics;
    if (!metricsConfig || metricsConfig.enabled !== true) return undefined;
    const { createProcessStatsCollectorIfEnabled, MetricsService } = await import('../metrics/index.js');
    try {
      const processCollector = createProcessStatsCollectorIfEnabled(metricsConfig);
      return new MetricsService(metricsConfig, processCollector);
    } catch (err) {
      this.log?.error?.('Failed to wire /metrics endpoint', err as Error);
      throw err;
    }
  }

  public static bootstrap(serverClass: ServerClass): Promise<FrontMcpInstance | undefined>;
  public static bootstrap(options: FrontMcpConfigInput | FrontMcpConfigType): Promise<FrontMcpInstance | undefined>;
  public static async bootstrap(
    optionsOrClass: FrontMcpConfigInput | FrontMcpConfigType | ServerClass,
  ): Promise<FrontMcpInstance | undefined> {
    if (isSchemaExtraction()) return undefined;
    const options = resolveConfigInput<FrontMcpConfigInput | FrontMcpConfigType>(optionsOrClass, 'bootstrap()');
    if (getRuntimeContext().runtime === 'browser') {
      const { BrowserEntryPointUnavailableError } = await import('../errors/browser-entry-point.errors.js');
      throw new BrowserEntryPointUnavailableError('bootstrap');
    }
    // `frontmcp start --db`, `frontmcp socket --db` and the generated installer
    // hand the database location over as FRONTMCP_SQLITE_PATH.
    const sqlitePath = process.env['FRONTMCP_SQLITE_PATH'];
    const parsedConfig = parseSetConfigKeys(
      sqlitePath
        ? {
            ...options,
            sqlite: { ...((options.sqlite as Record<string, unknown> | undefined) ?? {}), path: sqlitePath },
          }
        : options,
    );

    const detachedRunId = detachedJobRunId();
    if (detachedRunId) return exitAfterDetachedRun(parsedConfig, detachedRunId);

    // When FRONTMCP_DAEMON_SOCKET is set (e.g., SEA binary started as daemon),
    // run in Unix socket mode instead of normal HTTP server
    const daemonSocket = process.env['FRONTMCP_DAEMON_SOCKET'];
    if (daemonSocket) {
      await FrontMcpInstance.runUnixSocket({ ...parsedConfig, socketPath: daemonSocket });
      return undefined;
    }

    markEntryServer(parsedConfig);
    const sessionSecretMissing = parsedConfig.serve !== false && checkNodeSessionSecret(parsedConfig);
    if (parsedConfig.serve !== false) {
      (await import('./explicit-auth.check.js')).assertExplicitAuth(parsedConfig);
      (await import('./production-throttle.js')).applyProductionThrottle(parsedConfig);
    }
    const frontMcp = new FrontMcpInstance(parsedConfig);
    await frontMcp.ready;
    if (sessionSecretMissing) frontMcp.reportMissingSessionSecret();
    if (parsedConfig.serve !== false) await frontMcp.reportInMemoryState('process');

    await frontMcp.startOrRelease();
    exitOnShutdownSignals(() => frontMcp.shutdown(), {
      logger: frontMcp.log,
      whenOrphaned: parsedConfig.lifecycle?.exitWhenOrphaned ? {} : undefined,
    });
    frontMcp.log?.info('FrontMCP bootstrap complete');
    return frontMcp;
  }

  /**
   * Creates and initializes a FrontMCP instance without starting the HTTP server.
   * Returns the host's handler for serverless deployments (Vercel, Lambda), also with `serve: false`: the built-in
   * host's Node request listener `(req, res)`, or the Express app on `expressHost()`.
   *
   * @example
   * // In index.ts for Vercel
   * import { FrontMcpInstance } from '@frontmcp/sdk';
   * import config from '../src/main';
   *
   * export default FrontMcpInstance.createHandler(config);
   */
  public static createHandler(serverClass: ServerClass): Promise<unknown>;
  public static createHandler(options: FrontMcpConfigInput | FrontMcpConfigType): Promise<unknown>;
  public static async createHandler(options: FrontMcpConfigInput | FrontMcpConfigType | ServerClass): Promise<unknown> {
    const { server } = await FrontMcpInstance.preparedServer(
      resolveConfigInput<FrontMcpConfigInput | FrontMcpConfigType>(options, 'createHandler()'),
      'a serverless handler (createHandler)',
    );
    return server.getHandler();
  }

  /**
   * Like {@link createHandler}, but returns a Node request listener `(req, res)` on any host. Its `close()` shuts
   * the server down, as `shutdown()` does. `serve: false` makes no
   * difference here: the listener never listens on a port of its own.
   *
   * @example
   * http.createServer(await FrontMcpInstance.createRequestListener(config)).listen(3000);
   */
  public static createRequestListener(serverClass: ServerClass): Promise<FrontMcpRequestListener>;
  public static createRequestListener(
    options: FrontMcpConfigInput | FrontMcpConfigType,
  ): Promise<FrontMcpRequestListener>;
  public static async createRequestListener(
    options: FrontMcpConfigInput | FrontMcpConfigType | ServerClass,
  ): Promise<FrontMcpRequestListener> {
    const { instance, server } = await FrontMcpInstance.preparedServer(
      resolveConfigInput<FrontMcpConfigInput | FrontMcpConfigType>(options, 'createRequestListener()'),
      'a request listener (createRequestListener)',
    );
    try {
      const listener = server.getRequestListener();
      if (!listener) {
        throw new HttpHostFeatureError(
          'createRequestListener()',
          'the http.hostFactory host has no getRequestListener()',
        );
      }
      // A Node server that a tool opens calls it inside that tool's request
      const requestListener: RequestListener = (request, response) => leaveRequest(() => listener(request, response));
      return Object.assign(requestListener, { close: () => instance.shutdown() });
    } catch (error) {
      // shutdown() logs any step that fails; the caller needs the reason no listener was returned
      await instance.shutdown().catch(() => undefined);
      throw error;
    }
  }

  /** A server built and prepared without listening, for a handler a platform calls. */
  private static async preparedServer(
    options: FrontMcpConfigInput | FrontMcpConfigType,
    entry: string,
  ): Promise<{ instance: FrontMcpInstance; server: FrontMcpServer }> {
    const parsedConfig = parseSetConfigKeys(options);
    const sessionSecretMissing = checkNodeSessionSecret(parsedConfig);
    (await import('./explicit-auth.check.js')).assertExplicitAuth(parsedConfig);
    (await import('./production-throttle.js')).applyProductionThrottle(parsedConfig);
    // `serve: false` only keeps a server from listening on a port, which a handler never does: build its HTTP host
    // anyway, or the handler would have nothing to serve requests with (#1619)
    const frontMcp = new FrontMcpInstance(
      parsedConfig.serve === false ? { ...parsedConfig, serve: true } : parsedConfig,
    );
    await frontMcp.ready;
    if (sessionSecretMissing) frontMcp.reportMissingSessionSecret();
    await frontMcp.reportInMemoryState('serverless');

    const server = frontMcp.providers.get(FrontMcpServer);
    if (!server) {
      throw new ServerNotFoundError();
    }

    try {
      // Wire health service for serverless mode
      await frontMcp.wireHealthService(server);

      frontMcp.wireClientIpCheck(server);

      // Wire metrics service for serverless mode (issue #397)
      await frontMcp.wireMetricsService(server);

      server.prepare();
      await frontMcp.emitProvidersReady();
    } catch (error) {
      // shutdown() logs any step that fails; the caller needs the reason no handler was returned
      await frontMcp.shutdown().catch(() => undefined);
      throw error;
    }
    warnUserContentIgnored(frontMcp.log, frontMcp.config.http, entry);
    frontMcp.log?.info('FrontMCP handler created (serverless mode)');
    return { instance: frontMcp, server };
  }

  /**
   * Creates and initializes a FrontMCP instance and returns a Web-standard
   * `fetch` handler — `(request: Request) => Promise<Response>` — backed by the
   * MCP WebStandard transport. Unlike {@link createHandler} this needs no
   * Express / Node `req`/`res` and runs on V8-isolate targets (Cloudflare
   * Workers, Deno Deploy, Bun).
   *
   * A server the startup checks refuse (an entry whose `approval`, `featureFlag`
   * or `authorities` nothing enforces, a missing secret, ...) rejects here, as
   * with {@link createDirect}. On an edge isolate the server is built on its
   * first request instead (see below).
   *
   * @example
   * // worker entry
   * const handler = await FrontMcpInstance.createFetchHandler(config);
   * export default { fetch: (request) => handler(request) };
   *
   * @param handlerOptions.sessionRouter - Offers the primary scope's MCP requests to a stateful
   *   session host first, such as `@frontmcp/edge`'s Durable Object router.
   * @param handlerOptions.keepsSessions - `false` when the router has no session host as the server starts: it then
   *   does not ask for `MCP_SESSION_SECRET`
   * @param handlerOptions.clock - Does the server's work that no request starts, when the host calls its `tick()`.
   * @param handlerOptions.backgroundRuns - Runs the server's background tasks, as `@frontmcp/edge`'s
   *   Durable Objects do: nothing goes on in an edge isolate after its answer.
   * @param handlerOptions.changeHub - Tells the streams that are open in other isolates and Durable Objects what changes
   * @param handlerOptions.notice - What the server logs of its host's settings once it serves
   */
  public static createFetchHandler(
    serverClass: ServerClass,
    handlerOptions?: FetchHandlerHostOptions,
  ): Promise<WebFetchHandler>;
  public static createFetchHandler(
    options: FrontMcpConfigInput | FrontMcpConfigType,
    handlerOptions?: FetchHandlerHostOptions,
  ): Promise<WebFetchHandler>;
  public static async createFetchHandler(
    optionsOrClass: FrontMcpConfigInput | FrontMcpConfigType | ServerClass,
    { keepsSessions, clock, backgroundRuns, changeHub, notice, ...handlerOptions }: FetchHandlerHostOptions = {},
  ): Promise<WebFetchHandler> {
    const options = resolveConfigInput<FrontMcpConfigInput | FrontMcpConfigType>(
      optionsOrClass,
      'createFetchHandler()',
    );
    const { createDeferredServerBuild, createServerFetchHandler, startupFailureResponse } =
      await import('../transport/web-fetch-handler.js');
    const build = async (deferred: boolean): Promise<WebFetchHandler> => {
      let frontMcp: FrontMcpInstance | undefined;
      try {
        // A fetch handler never listens, so it gets no HTTP host (a browser or worker build has no Express)
        const parsedConfig = parseSetConfigKeys({ ...options, serve: false });
        // Only a session's host sends session ids; the handler itself keeps no sessions
        const sessionSecretMissing =
          (keepsSessions ?? handlerOptions.sessionRouter !== undefined) &&
          checkSessionSecret(parsedConfig, '2026-07-28');
        (await import('./explicit-auth.check.js')).assertExplicitAuth(parsedConfig);
        (await import('./production-throttle.js')).applyProductionThrottle(parsedConfig);
        if (clock) setServerClock(parsedConfig, clock);
        if (backgroundRuns) setBackgroundRunHost(parsedConfig, backgroundRuns);
        if (changeHub) setChangeHubHost(parsedConfig, changeHub);
        frontMcp = new FrontMcpInstance(parsedConfig);
        await frontMcp.ready;
        await frontMcp.reportInMemoryState('serverless');
        if (sessionSecretMissing) frontMcp.reportMissingSessionSecret();
        const scope = frontMcp.getPrimaryScope() as Scope | undefined;
        if (!scope) {
          throw new ServerNotFoundError();
        }
        // `/metrics` is served by the handler too (#680 — it answered 404), from the same service
        // the Express host registers as a route.
        const metricsService = await frontMcp.createMetricsService();
        const metricsConfig = frontMcp.config.metrics;
        await frontMcp.emitProvidersReady();
        warnUserContentIgnored(
          frontMcp.log,
          frontMcp.config.http,
          'a fetch handler for Workers and edge runtimes (createFetchHandler)',
        );
        frontMcp.log?.info('FrontMCP fetch handler created (web-standard transport)');
        if (notice) frontMcp.log?.info(notice);
        return createServerFetchHandler(scope, frontMcp.getScopes() as Scope[], {
          ...(metricsService && metricsConfig && { metrics: { service: metricsService, config: metricsConfig } }),
          ...handlerOptions,
        });
      } catch (err) {
        // A deferred build fails on a request, which may only be answered with a code and a remedy:
        // the server's own log is where its operator reads why it didn't start. A config the schema
        // refuses fails before there is a logger.
        if (deferred) {
          const configIssues = describeConfigIssues(err);
          const message =
            'FrontMCP failed to start; requests are refused until a retry succeeds' +
            (configIssues ? `. Invalid configuration: ${configIssues}` : '');
          if (frontMcp?.log) frontMcp.log.error(message, err);
          else console.error(`[frontmcp] ${message}`, err);
        }
        // The next request builds another server
        if (frontMcp) return frontMcp.releaseFailedStart(err);
        throw err;
      }
    };

    // Where the runtime allows it, build now, so a misconfigured server fails where it is created.
    if (!isEdgeRuntime()) return build(false);

    // On an edge isolate (Cloudflare Workers, Vercel Edge, Deno) the @FrontMcp decorator, or the
    // worker module, runs this at module-eval (global) scope, where timers / random / I-O are
    // forbidden — yet scope initialization legitimately does those (e.g. ProviderRegistry's session
    // cleanup interval), and a Worker's secrets only arrive with its first request. So ALL
    // instance/scope construction is deferred to the first request, and only the startup checks the
    // config's metadata settles run here. The build runs once and is kept; concurrent first
    // requests share the same in-flight build.
    const { assertStaticStartupConfig } = await import('./static-startup.check.js');
    assertStaticStartupConfig(options);
    // A failed build is kept and refuses requests until its retry delay passes (1 s, doubling up to
    // 60 s), so a transient failure doesn't brick the isolate and a permanent one isn't rebuilt by
    // every request.
    const server = createDeferredServerBuild(() => build(true));
    if (clock) clock.buildServer = () => server.get();

    // #536 — `ctx` and `env` must reach the inner handler: `ctx.waitUntil` keeps
    // the isolate alive for a streaming body, and `env` carries the Worker's
    // bindings (KV, D1, R2, Durable Objects). The memoizing wrapper used to drop
    // both, which made them unreachable through the decorator-build path.
    return async (request: Request, ctx?: FetchHandlerCtx, env?: unknown): Promise<Response> => {
      // A store named by a Worker binding may look for it while the server is built.
      setWorkerBindings(env);
      let inner: WebFetchHandler;
      try {
        inner = await runCancellable(ctx, () => server.get());
      } catch (err) {
        // #546 — a build failure happens before any flow exists to map it. Thrown out of the handler,
        // the platform would answer its own opaque 500. Every failure is answered with a code and a
        // remedy instead: a configuration fault (a missing secret, a startup check, an invalid config)
        // as 500 `server_misconfigured`, anything else (a remote that refused the connection, a package
        // that failed to load) as 503 `server_unavailable` with `Retry-After`.
        return startupFailureResponse(err, server.retryAfterSeconds());
      }
      return inner(request, ctx, env);
    };
  }

  /**
   * Creates and initializes a FrontMCP instance without starting any server.
   * Returns the instance for graph extraction and introspection purposes.
   *
   * @example
   * // For graph visualization
   * const instance = await FrontMcpInstance.createForGraph(config);
   * const scopes = instance.getScopes();
   *
   * @param host.clock - As for {@link createFetchHandler}, for a host that serves the instance itself: the ticks do the
   *   work of this server from its {@link emitProvidersReady} on.
   * @param host.backgroundRuns - As for {@link createFetchHandler}, for a host that serves the instance itself
   * @param host.changeHub - As for {@link createFetchHandler}
   * @param host.sessionMessages - Takes the status, progress and log lines of the background tasks this server runs to
   *   the clients of sessions that another place holds
   */
  public static createForGraph(serverClass: ServerClass, host?: GraphHostOptions): Promise<FrontMcpInstance>;
  public static createForGraph(options: FrontMcpConfigInput, host?: GraphHostOptions): Promise<FrontMcpInstance>;
  public static async createForGraph(
    optionsOrClass: ConfigOrServerClass,
    { clock, backgroundRuns, changeHub, sessionMessages }: GraphHostOptions = {},
  ): Promise<FrontMcpInstance> {
    const options = resolveConfigInput(optionsOrClass, 'createForGraph()');
    // Never listens, so no HTTP host: a browser build has no Express
    const parsedConfig = parseSetConfigKeys({ ...options, serve: false });
    if (clock) setServerClock(parsedConfig, clock);
    if (backgroundRuns) setBackgroundRunHost(parsedConfig, backgroundRuns);
    if (changeHub) setChangeHubHost(parsedConfig, changeHub);
    if (sessionMessages) setSessionMessageSender(parsedConfig, sessionMessages);
    const frontMcp = new FrontMcpInstance(parsedConfig);
    await frontMcp.ready;
    return frontMcp;
  }

  /** @internal The instance `connect()` serves in process: it never listens, and its scopes are direct-only. */
  public static async createForConnect(options: FrontMcpConfigInput): Promise<FrontMcpInstance> {
    const parsedConfig = parseSetConfigKeys({ ...options, serve: false });
    markDirectOnly(parsedConfig);
    const frontMcp = new FrontMcpInstance(parsedConfig);
    await frontMcp.ready;
    return frontMcp;
  }

  /**
   * Creates a FrontMCP instance optimized for CLI execution.
   * Skips non-essential registries (UI widget compilation, event stores,
   * elicitation stores) for faster startup (~100-150ms savings).
   *
   * @example
   * const instance = await FrontMcpInstance.createForCli(config);
   * const scopes = instance.getScopes();
   */
  public static async createForCli(options: FrontMcpConfigInput): Promise<FrontMcpInstance> {
    // Under the build flag the decorator left the store settings unvalidated (#1041), and the lite schema skips some
    const config = getEnvFlag('FRONTMCP_BUILD_EXTRACT') ? parseSetConfigKeys(options) : options;
    const frontMcp = new FrontMcpInstance(await parseCliConfig(config, { fileLog: true }));
    await frontMcp.ready;
    return frontMcp;
  }

  /** @internal What a build boots to read a server: CLI mode, in process only, no log file and no store to connect. */
  public static async createForManifest(options: FrontMcpConfigInput): Promise<FrontMcpInstance> {
    const parsedConfig = withoutCheckedStores(await parseCliConfig(withoutStores(options), { fileLog: false }));
    markDirectOnly(parsedConfig);
    markManifestMode(parsedConfig);
    const frontMcp = new FrontMcpInstance(parsedConfig);
    await frontMcp.ready;
    return frontMcp;
  }

  /**
   * Creates a DirectMcpServer from a FrontMCP configuration.
   * This provides direct programmatic access to MCP operations
   * without requiring HTTP transport.
   *
   * Use cases:
   * - Unit/integration testing tools, resources, prompts
   * - Embedding MCP capabilities in other applications
   * - CLI tools that need direct access
   * - Agent backends with custom invocation
   *
   * It serves the server's main endpoint. `endpoint.app` names an app with an endpoint of its own (each app's with
   * `splitByApp`, a `standalone` app's otherwise) to serve that one instead; see {@link getAppScope}.
   *
   * `options.workerEnv` sets the platform bindings every call reads as `this.workerEnv` unless the call
   * (`DirectCallOptions.workerEnv`) or client (`ConnectOptions.workerEnv`) passes its own (#706).
   *
   * The server never listens, so of `http` it takes only `forwardHeaders`: a call's `metadata.customHeaders` keeps
   * the headers it names, besides `x-frontmcp-*`, as an HTTP request does (#1052).
   *
   * @example
   * ```typescript
   * import { FrontMcpInstance } from '@frontmcp/sdk';
   * import MyServer from './my-server';
   *
   * const server = await FrontMcpInstance.createDirect(MyServer);
   *
   * // List all tools
   * const tools = await server.listTools();
   *
   * // Call a tool with auth context
   * const result = await server.callTool('my-tool', { param: 'value' }, {
   *   authContext: { sessionId: 'user-123', token: 'jwt-token' }
   * });
   *
   * // Cleanup when done
   * await server.dispose();
   * ```
   */
  public static createDirect(serverClass: ServerClass, endpoint?: { app?: string }): Promise<DirectMcpServer>;
  public static createDirect(
    options: FrontMcpConfigInput & DirectServerOptions,
    endpoint?: { app?: string },
  ): Promise<DirectMcpServer>;
  public static async createDirect(
    options: (FrontMcpConfigInput & DirectServerOptions) | ServerClass,
    endpoint?: { app?: string },
  ): Promise<DirectMcpServer> {
    // `workerEnv` is the direct server's default bindings (#706), held by the server, not config
    const { workerEnv, ...config } = resolveConfigInput<FrontMcpConfigInput & DirectServerOptions>(
      options,
      'createDirect()',
    );
    // Parse config through Zod to apply defaults, then disable HTTP server
    const parsedConfig = parseSetConfigKeys({
      ...config,
      // Direct access never listens: no HTTP host (a browser build has no Express), so of `http` only the
      // headers in-process calls keep apply (#1052)
      http: config.http?.forwardHeaders ? { forwardHeaders: config.http.forwardHeaders } : undefined,
      serve: false,
    });
    markDirectOnly(parsedConfig);
    const frontMcp = new FrontMcpInstance(parsedConfig);
    await frontMcp.ready;

    try {
      // The scope holding the server's own apps (not a standalone app's), or the one `endpoint.app` names
      const scope = endpoint?.app === undefined ? frontMcp.getPrimaryScope() : frontMcp.getAppScope(endpoint.app);
      if (!scope) {
        throw new InternalMcpError('No scopes initialized. Ensure at least one app is configured.');
      }

      frontMcp.log?.info('FrontMCP direct server created');
      // Disposing the server tears down every scope of the instance, not only the one it serves
      const server = new DirectMcpServerImpl(scope as Scope, () => frontMcp.shutdown(), { workerEnv });
      await frontMcp.emitProvidersReady();
      return server;
    } catch (error) {
      // shutdown() logs any step that fails; the caller needs the reason no server was created
      await frontMcp.shutdown().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Runs the FrontMCP server on a Unix socket for local-only access.
   *
   * This enables a persistent background FrontMCP server accessible only via
   * a Unix `.sock` file. The entire HTTP feature set (streamable HTTP, SSE,
   * elicitation, sessions) works unchanged over Unix sockets.
   *
   * The file mode of the socket (0600) is its access control: every process of the
   * account that runs the server can call it, and no other user. So a production
   * server without `auth` starts here, in public mode. Set `auth` when something
   * else, such as a reverse proxy, passes requests of others on to the socket. The
   * production limits of an HTTP server (`PRODUCTION_THROTTLE_DEFAULTS`) apply.
   *
   * Pass the same config object you give to `@FrontMcp()` (not the decorated
   * class — spreading a class yields no config) plus the socket path.
   *
   * SIGTERM and SIGINT run the graceful {@link shutdown} and exit, as `bootstrap()` does for
   * the TCP server; `close()` runs the same shutdown without exiting. With
   * `lifecycle.exitWhenOrphaned: true` the parent process exiting does too.
   *
   * @example
   * ```typescript
   * import { FrontMcpInstance } from '@frontmcp/sdk';
   * import { serverConfig } from './server-config';
   *
   * const handle = await FrontMcpInstance.runUnixSocket({
   *   ...serverConfig,
   *   socketPath: '/tmp/my-app.sock',
   *   sqlite: { path: '~/.frontmcp/data/my-app.sqlite' },
   * });
   *
   * // Later: graceful shutdown
   * await handle.close();
   * ```
   */
  public static async runUnixSocket(
    options: (FrontMcpConfigInput | FrontMcpConfigType) & {
      socketPath: string;
      sqlite?: SqliteOptionsInput;
    },
  ): Promise<{ close: () => Promise<void> }> {
    if (isSchemaExtraction()) return { close: async () => undefined };
    if (getRuntimeContext().runtime === 'browser') {
      const { BrowserEntryPointUnavailableError } = await import('../errors/browser-entry-point.errors.js');
      throw new BrowserEntryPointUnavailableError('runUnixSocket');
    }
    const { socketPath, sqlite, ...configInput } = options;
    const detachedRunId = detachedJobRunId();
    if (detachedRunId) {
      return exitAfterDetachedRun({ ...configInput, ...(sqlite ? { sqlite } : {}) }, detachedRunId);
    }

    // Parse config with HTTP enabled, overriding socketPath
    const parsedConfig = parseSetConfigKeys({
      ...configInput,
      http: {
        ...((configInput.http as Record<string, unknown>) ?? {}),
        socketPath,
      },
      // Merge sqlite config if provided
      ...(sqlite ? { sqlite } : {}),
    });

    markEntryServer(parsedConfig);
    const sessionSecretMissing = checkNodeSessionSecret(parsedConfig);
    // The socket file, which only its owner can open, says who may call the server, so `auth` may be left out here
    (await import('./production-throttle.js')).applyProductionThrottle(parsedConfig);
    const frontMcp = new FrontMcpInstance(parsedConfig);
    await frontMcp.ready;
    if (sessionSecretMissing) frontMcp.reportMissingSessionSecret();
    await frontMcp.reportInMemoryState('process');

    await frontMcp.startOrRelease();
    frontMcp.log?.info(`MCP server listening on unix://${socketPath}`);

    // The graceful shutdown of the TCP server (#712). Closing the server removes its socket file, and the next
    // start clears one a crash left behind, so nothing here unlinks a path a replacement may already hold.
    const shutdown = () => frontMcp.shutdown();
    const removeSignalHandlers = exitOnShutdownSignals(shutdown, {
      logger: frontMcp.log,
      whenOrphaned: parsedConfig.lifecycle?.exitWhenOrphaned ? {} : undefined,
    });

    const close = async () => {
      removeSignalHandlers();
      await shutdown();
    };

    return { close };
  }

  /**
   * Runs the FrontMCP server over **stdio** (stdin/stdout JSON-RPC) for local
   * MCP clients such as Claude Desktop, Claude Code, and Cursor. Connects the
   * transport and resolves once it is connected, with the server running: it
   * keeps serving until the connection closes, then shuts down (see below). Code
   * after `await runStdio(...)` runs while the server serves. **No TCP port is
   * bound** — the HTTP server is disabled for this entry point (#451).
   *
   * One connection serves every revision: `initialize` opens a session, a 2026-07-28 request is served statelessly.
   *
   * Callers are anonymous unless `auth.stdio` names one, read once at startup: a token from `FRONTMCP_STDIO_TOKEN`
   * verified as an HTTP bearer is, the OS user, or claims a function builds. A failure stops the server.
   *
   * Log lines go to stderr and to a file under `~/.frontmcp/logs/`, never to stdout, which carries the JSON-RPC
   * frames. Without a `logging` option they are written as with `logging: {}`: at `FRONTMCP_LOG_LEVEL`, or `info`.
   *
   * When stdin ends or the parent process exits, the server shuts down as on SIGTERM and exits 0, so a client that
   * dies leaves no orphan behind; when stdin ends, the requests in flight are answered first (for up to 2 seconds).
   * `lifecycle: { exitWhenOrphaned: false }` turns that off.
   *
   * Accepts either a `@FrontMcp`-decorated class or the same config object you
   * pass to `@FrontMcp()` (#450).
   *
   * IMPORTANT — importing a `@FrontMcp`-decorated class starts an HTTP server at
   * import time unless `FRONTMCP_STDIO=1` is set *before* the import. Two safe
   * patterns avoid that:
   *
   * 1. Built bundles — `frontmcp build --target node`, then run the emitted
   *    runner with `--stdio` (it sets `FRONTMCP_STDIO=1` for you, so the
   *    decorator serves over stdio). A `--target cli` binary supports
   *    `<bin> --stdio` the same way.
   * 2. Hand-written entry — keep the config object in its own module (no
   *    decorated class in the import graph) and pass it directly, as below.
   *
   * @example Hand-written stdio entry (config kept separate from the class)
   * ```typescript
   * // server-config.ts — a plain object, no @FrontMcp decorator here
   * export const serverConfig = { info: { name: 'my-server', version: '0.1.0' }, apps: [MyApp] };
   *
   * // stdio.ts
   * import { FrontMcpInstance } from '@frontmcp/sdk';
   * import { serverConfig } from './server-config';
   * FrontMcpInstance.runStdio(serverConfig);
   * ```
   *
   * @example Claude Desktop config (built `--target node` runner)
   * ```json
   * {
   *   "mcpServers": {
   *     "my-server": { "command": "/abs/path/dist/node/my-server", "args": ["--stdio"] }
   *   }
   * }
   * ```
   */
  public static async runStdio(optionsOrClass: ConfigOrServerClass): Promise<void> {
    if (isSchemaExtraction()) return;
    // Resolve a decorated class to its stored config, or accept a raw config
    // object (#450). Done FIRST — before any global side effects (console
    // redirection, env flags) — so invalid input fails fast and a failed
    // resolve never trips the single-connection guard below.
    const options = resolveConfigInput(optionsOrClass);
    const detachedRunId = detachedJobRunId();
    if (detachedRunId) return exitAfterDetachedRun(options, detachedRunId);

    // ── Stdio stdout protection ──────────────────────────────────────────
    // In stdio mode, stdout is the MCP JSON-RPC channel. ANY non-protocol
    // output (logs, warnings, debug prints) on stdout corrupts the wire.
    // Redirect all stdout-bound console methods to stderr BEFORE anything
    // else runs — this catches direct console.log() calls in SDK code,
    // plugins, adapters, and third-party dependencies.
    redirectConsoleToStderr();

    // Mark stdio mode so any @FrontMcp decorator imported from here on serves
    // over stdio rather than binding an HTTP port (#451). Guard against a
    // second stdio connection (decorator auto-serve plus an explicit call),
    // which would corrupt the JSON-RPC stream by attaching two transports to
    // the single stdin/stdout pair.
    process.env['FRONTMCP_STDIO'] = '1';
    if (stdioServing) {
      console.error('[FrontMCP] runStdio() called more than once; ignoring the duplicate stdio connection.');
      return;
    }
    stdioServing = true;
    // Track whether startup reached the point of attaching the stdio transport.
    // If initialization throws before that, reset the guard so a retry in the
    // same process isn't permanently ignored — the failed attempt never attached
    // a transport to stdin/stdout, so a second runStdio() is safe and necessary.
    let startupSucceeded = false;
    // Rollback hooks for resources created during startup, run newest-first if
    // initialization fails before the transport is attached. Without this, a
    // failed-then-retried startup (enabled by the guard reset) would leak the
    // prior attempt's scopes (sqlite/redis/channels), MCP server, and transport.
    const startupCleanups: Array<() => Promise<void> | void> = [];
    try {
      // Parse config: disable the HTTP server, route console logging to
      // stderr, and keep file logging. `serve: false` selects the no-op
      // server so no Express adapter is constructed and no TCP port can ever
      // bind (#451). console.* were rebound to stderr above, so the console
      // transport's diagnostics surface on the terminal while stdout stays
      // clean for MCP JSON-RPC; structured logs also persist to
      // ~/.frontmcp/logs/ (fix: stdio servers were previously silent on the
      // terminal — see issue 03).
      const parsedConfig = parseSetConfigKeys({
        ...options,
        http: undefined,
        serve: false,
      });
      const fileLogTransport = await loadFileLogTransport();
      // Console transport on (writes to the stderr-rebound console) + file
      // transport on (same file pattern as createForCli).
      if (parsedConfig.logging) {
        parsedConfig.logging.enableConsole = true;
        const transports = parsedConfig.logging.transports ?? [];
        if (!transports.includes(fileLogTransport)) {
          transports.push(fileLogTransport);
        }
        parsedConfig.logging.transports = transports;
      } else {
        // No `logging` option is `logging: {}`: the schema's defaults, without which the logger has no level
        (parsedConfig as Record<string, unknown>)['logging'] = {
          ...loggingOptionsSchema.parse({}),
          enableConsole: true,
          transports: [fileLogTransport],
        };
      }

      markEntryServer(parsedConfig);
      const frontMcp = new FrontMcpInstance(parsedConfig);
      await frontMcp.ready;
      // Scopes are now live (sqlite/redis/channels/jobs) — shut them down if a
      // later startup step throws.
      startupCleanups.push(() => frontMcp.releaseWithin(STDIO_SHUTDOWN_DEADLINE_MS));
      warnUserContentIgnored(frontMcp.log, options.http, 'a stdio server (runStdio)');

      // The scope holding the server's own apps, not a standalone app's
      const primaryScope = frontMcp.getPrimaryScope();
      if (!primaryScope) {
        throw new InternalMcpError('No scopes initialized. Ensure at least one app is configured.');
      }
      const scope = primaryScope as Scope;

      // Import the MCP handlers creator
      const { createMcpHandlers, registerMcpHandler } = await import('../transport/mcp-handlers/index.js');

      // Check for remote apps
      const hasRemoteApps = scope.apps?.getApps().some((app) => app.isRemote) ?? false;

      // Build server options with capabilities
      const hasResources = scope.resources.hasAny() || hasRemoteApps;
      const hasPrompts = scope.prompts.hasAny() || hasRemoteApps;

      const completionsCapability = hasPrompts || hasResources ? { completions: {} } : {};
      const remoteCapabilities = hasRemoteApps
        ? {
            tools: { listChanged: true },
            resources: { subscribe: true, listChanged: true },
            prompts: { listChanged: true },
          }
        : {};

      // Channel capabilities (experimental extension for Claude Code)
      const channelCapabilities = channelCapabilitiesOf(scope);

      // Compose `instructions` on every `initialize`, for that caller (see
      // initialize-request.handler.ts): dynamic skill registrations after boot
      // are reflected, and the skill catalog only names skills the caller may
      // see. No caller exists yet here, so the McpServer seed carries none.
      const composeInstructions = (caller?: { authInfo?: unknown }, clientName?: string): Promise<string> =>
        composeCallerInstructions(scope, { ctx: caller, clientName });
      const instructions = '';

      const serverOptions = {
        instructions,
        capabilities: {
          ...remoteCapabilities,
          ...scope.tools.getCapabilities(),
          ...scope.resources.getCapabilities(),
          ...scope.prompts.getCapabilities(),
          ...scope.agents.getCapabilities(),
          ...channelCapabilities,
          ...scope.events?.getCapabilities(),
          ...completionsCapability,
          ...computeTaskCapabilities(scope),
          logging: {},
        },
        serverInfo: scope.metadata.info,
      };

      // Create MCP server
      const mcpServer = createMcpServer(scope.metadata.info, serverOptions);
      startupCleanups.push(() => mcpServer.close());

      // Generate session ID for stdio connection
      const sessionId = newInProcessSessionId('stdio');
      const { resolveStdioAuthorization } = await import('../auth/stdio-identity.js');
      const callerAuthorization = await resolveStdioAuthorization(scope);
      const callerAuthInfo = callerAuthorization && authInfoFromAuthorization(callerAuthorization);

      // Register handlers with auth context injection
      const handlers = createMcpHandlers({ scope, serverOptions, composeInstructions });
      for (const handler of handlers) {
        // Wrap handler to inject auth context (same pattern as in-memory-server)
        const originalHandler = handler.handler;
        const wrappedHandler = async (request: unknown, ctx: Record<string, unknown>) => {
          // Inject auth info into context while preserving MCP SDK context properties
          // Merge with existing authInfo to avoid clobbering any existing properties
          const existingAuthInfo = ctx?.['authInfo'] as Record<string, unknown> | undefined;
          const enrichedCtx = {
            ...ctx,
            authInfo: { ...existingAuthInfo, ...callerAuthInfo, sessionId },
          };
          // The cast is safe: request type matches handler.requestSchema

          return originalHandler(request as any, enrichedCtx as any);
        };
        registerMcpHandler(mcpServer, handler.requestSchema, wrappedHandler);
      }

      // Create stdio transport and connect
      // `frontmcp dev --stdio --serve` forks us with an IPC channel instead of
      // giving us the real stdin/stdout.
      const { IpcServerTransport, isIpcStdioRequested } = await import('../transport/ipc-server.transport.js');
      const { StdioRevisionRouter } = await import('../transport/stdio-revision-router.js');
      const overIpc = isIpcStdioRequested();
      const stdioTransport = overIpc ? new IpcServerTransport() : new StdioServerTransport();
      // The router serves MCP 2026-07-28 messages itself and passes the rest to the session-era server.
      const transport = new StdioRevisionRouter(stdioTransport, {
        scope,
        principal: sessionId,
        authorization: callerAuthorization,
      });
      startupCleanups.push(() => transport.close());
      await mcpServer.connect(transport);
      // The transport now owns stdin/stdout — the guard must stay set even on a
      // later throw, otherwise a retry would attach a second transport and corrupt
      // the JSON-RPC stream.
      startupSucceeded = true;

      // The stdio session is channel capable with no client declaration; `initialize` subscribes it to the channels.
      scope.notifications.registerServer(sessionId, mcpServer, { stdio: true });
      await frontMcp.emitProvidersReady();

      // The graceful shutdown of the HTTP and socket servers (#712): every scope is shut down, then
      // disposed, so `onDispose` callbacks run under stdio too. It also runs when the client goes away.
      exitOnShutdownSignals(
        async (trigger) => {
          // A client that closed stdin may still read the replies to the requests it sent before.
          if (trigger === 'stdin-ended') await transport.whenIdle(STDIO_DRAIN_MS);
          scope.notifications.unregisterServer(sessionId, mcpServer);
          try {
            await frontMcp.shutdown();
          } finally {
            await mcpServer.close();
          }
        },
        {
          logger: frontMcp.log,
          deadlineMs: STDIO_SHUTDOWN_DEADLINE_MS,
          whenOrphaned:
            parsedConfig.lifecycle?.exitWhenOrphaned === false
              ? undefined
              : { stdin: overIpc ? undefined : process.stdin },
        },
      );
    } finally {
      if (!startupSucceeded) {
        // Roll back resources the partial startup created (newest-first), then
        // clear the guard so a retry starts clean. Best-effort — a cleanup
        // failure must not mask the original startup error.
        for (const cleanup of startupCleanups.reverse()) {
          try {
            await cleanup();
          } catch {
            /* ignore cleanup failure */
          }
        }
        stdioServing = false;
      }
    }
  }

  /**
   * Runs a stdio session of the shared local server `key`: the sessions of a key on this machine share one server
   * process, which the first of them starts by running this entry again, detached. Needs `@frontmcp/storage-sqlite`.
   * A session never attaches to a server older than its `info.version`: it replaces it (`replaceOlder`), moving the
   * sessions on it to the new one, or runs the server in its own process, as it does past `attachBudgetMs`; with
   * `spare`, it boots that server while it attaches. The server exits when idle (`idleTimeoutMs`) or once its
   * `checkout` folder is removed. It serves the config's `http.routes`, people sign-in (`http.auth`) and `@HttpRoute`
   * pages beside MCP, and runs detached jobs: their runners run this entry again, which hands each one to its run.
   * A function `key` is read again when `rereadKey.file` changes, and moves the session to the new key's server.
   *
   * @example
   * ```typescript
   * import { FrontMcpInstance } from '@frontmcp/sdk';
   * import { serverConfig } from './server-config';
   *
   * FrontMcpInstance.runShared(serverConfig, { key: 'my-server' });
   * ```
   */
  public static async runShared(optionsOrClass: ConfigOrServerClass, shared: SharedServerOptions): Promise<void> {
    if (isSchemaExtraction()) return;
    const options = resolveConfigInput(optionsOrClass, 'runShared()');
    // The shared server, and a session's own, start detached runs by running this entry again
    const detachedRunId = detachedJobRunId();
    if (detachedRunId) return exitAfterDetachedRun(options, detachedRunId);
    const { runShared } = await import('#shared-server');
    await runShared(options, shared, (config) => new FrontMcpInstance(config));
  }
}
