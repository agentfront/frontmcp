/**
 * `@frontmcp/edge` — run a FrontMCP server on a V8-isolate runtime
 * (Cloudflare Workers, Deno Deploy, Bun) from a plain config object.
 *
 * No `@FrontMcp` decorator, no `frontmcp build` step: the edge entry imports
 * this package, passes a config, and exports the returned `fetch` handler. The
 * bundler (wrangler/esbuild) handles the rest.
 *
 * ```ts
 * // worker.ts (~10 lines)
 * import { createEdgeMcp } from '@frontmcp/edge';
 * import { MyApp } from './apps';
 *
 * export default createEdgeMcp({
 *   info: { name: 'my-worker', version: '1.0.0' },
 *   apps: [MyApp],
 *   tasks: { enabled: false }, // edge has no Redis here
 * });
 * ```
 *
 * **Managed mode** (auto-updating): point it at a SaaS endpoint serving a
 * signed skilled-openapi bundle (OpenAPI → skills + tools), pulled on the first
 * request and refreshed from a Cron Trigger — no redeploy on capability changes.
 *
 * ```ts
 * export default createEdgeMcp({
 *   info: { name: 'my-worker', version: '1.0.0' },
 *   apps: [],
 *   tasks: { enabled: false },
 *   managed: {
 *     loadPlugin: () => import('@frontmcp/plugin-skilled-openapi'),
 *     endpoint: 'https://cloud.frontmcp.dev/v1/bundles/acme',
 *     authToken: env.FRONTMCP_PULL_TOKEN,
 *     expectedAudience: 'acme-mcp',
 *     jwksUrl: 'https://cloud.frontmcp.dev/.well-known/jwks.json',
 *     expectedIssuer: 'https://cloud.frontmcp.dev',
 *     // The bundle server's signing public key; the jwksUrl keys verify only the pull token.
 *     trustedKeys: [{ keyId: 'acme-2026-11', alg: 'EdDSA', publicKeyPem: env.BUNDLE_SIGNING_KEY }],
 *   },
 * });
 * ```
 */
import {
  applyProductionThrottle,
  assertExplicitAuth,
  assertStaticStartupConfig,
  createDeferredServerBuild,
  createServerFetchHandler,
  FrontMcpInstance,
  reportEdgeStartup,
  ServerClock,
  startupFailureResponse,
  type FetchHandlerCtx,
  type GraphHostOptions,
  type SkillIndexCache,
  type WebFetchHandler,
} from '@frontmcp/sdk';
import { runCancellable, setWorkerBindings } from '@frontmcp/utils';

import { StorageDurableObject } from './auth-store';
import { createEdgeChangeHub, DEFAULT_HUB_BINDING, HubDurableObject } from './change-hub';
import { DEFAULT_CLOCK_CRON, type EdgeClockOptions } from './clock';
import type { EdgeBundleCacheFactory, EdgeBundleCacheStore } from './kv-cache';
import { buildManagedOpenApiPluginOptions, type ManagedEdgeOptions } from './managed';
import { PushReplayDurableObject, resolvePushReplayStore, type EdgePushReplayStore } from './push-replay';
import { createEdgeRunDurableObject, createEdgeRunHost, DEFAULT_RUNS_BINDING } from './run-host';
import { createEdgeSessionDurableObject, createEdgeSessionRouter, warningWithoutSessionObjects } from './session-host';
import { createEdgeSessionMessageSender, noticeWithoutNotifications } from './session-messages';
import { kvSkillIndexCacheFromEnv, type EdgeSkillIndexCacheFactory } from './skill-index-cache';
import { logStartFailure } from './start-failure';

/** On Deno and Bun the second `fetch` argument is `info` / `server`; on Workers it is `env`, never a peer source. */
function isDenoOrBunRuntime(): boolean {
  return 'Deno' in globalThis || 'Bun' in globalThis;
}

export {
  createDecoratedWorker,
  DEFAULT_AUTH_STORE_BINDING,
  DEFAULT_DECORATED_SESSION_BINDING,
  withAuthTokenStorage,
  type DecoratedWorker,
  type DecoratedWorkerOptions,
} from './decorated-worker';
export {
  AuthStoreCallError,
  AuthStoreDurableObject,
  DurableObjectStorageAdapter,
  DurableObjectStorageClient,
  StorageDurableObject,
  type DurableObjectKeyValueStorage,
} from './auth-store';
export { HubDurableObject } from './change-hub';
export {
  CloudflareD1StorageAdapter,
  CloudflareDurableObjectStorageAdapter,
  CloudflareKvStorageAdapter,
  setWorkerBindings,
  type CloudflareD1AdapterOptions,
  type CloudflareDurableObjectAdapterOptions,
  type CloudflareKvAdapterOptions,
} from '@frontmcp/utils';
export { DEFAULT_CLOCK_CRON, type EdgeClockOptions } from './clock';
export type { ManagedEdgeConfirmOptions, ManagedEdgeOptions } from './managed';
export { buildManagedOpenApiPluginOptions } from './managed';
export {
  createKvBundleCache,
  kvBundleCacheFromEnv,
  type EdgeBundleCacheFactory,
  type EdgeBundleCacheStore,
  type EdgeKvNamespace,
  type KvBundleCacheOptions,
} from './kv-cache';
export type { EdgePushReplayStore, EdgePushReplayStoreFactory } from './push-replay';
export {
  createKvSkillIndexCache,
  kvSkillIndexCacheFromEnv,
  type EdgeSkillIndexCacheFactory,
  type KvSkillIndexCacheOptions,
} from './skill-index-cache';

/**
 * Well-known DI token `@frontmcp/plugin-skilled-openapi` reads to pick up
 * host-injected runtime deps (KV cache + `disablePolling`) and to hand back the
 * refresh a Cron run calls. Resolved via `Symbol.for(...)` on both sides so the edge
 * needs no static import of the (optional-peer) plugin. Must match
 * `SKILLED_OPENAPI_RUNTIME_DEPS_TOKEN` in the plugin.
 */
const RUNTIME_DEPS_TOKEN = Symbol.for('frontmcp:skilled-openapi:runtime-deps');

const SKILLED_OPENAPI_PACKAGE = '@frontmcp/plugin-skilled-openapi';
const LOAD_PLUGIN_HINT = `pass managed.loadPlugin: () => import('${SKILLED_OPENAPI_PACKAGE}') and install it with npm i ${SKILLED_OPENAPI_PACKAGE}`;

/** The Skilled OpenAPI plugin class from `managed.loadPlugin`; a missing package fails with the one to install. */
async function loadSkilledOpenApiPlugin(managed: ManagedEdgeOptions): Promise<{ init(options: unknown): unknown }> {
  let mod: unknown;
  try {
    mod = await managed.loadPlugin();
  } catch (error) {
    const { code, message } = Object(error) as { code?: unknown; message?: unknown };
    const missing = code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND';
    if (missing && String(message).includes(SKILLED_OPENAPI_PACKAGE)) {
      throw new Error(`createEdgeMcp(managed) needs the ${SKILLED_OPENAPI_PACKAGE} package: ${LOAD_PLUGIN_HINT}`, {
        cause: error,
      });
    }
    throw error;
  }
  // The packed (CJS) and workspace (ESM) builds expose the default export through different namespace shapes
  return (mod as { default: { init(options: unknown): unknown } }).default;
}

/** What the plugin's last bundle sync came to, as its `BundleSyncOutcome` says (only the fields a Cron run reads). */
interface BundleSyncOutcome {
  status: 'applied' | 'unchanged' | 'refused' | 'failed';
  bundleId?: string;
  bundleVersion?: string;
  reason?: string;
  tokenFailure?: string;
  cacheFallback?: boolean;
}

/**
 * What the plugin hands back for Cron runs. `start()` makes sure its bundle sync has started; `refresh()` pulls a fresh
 * bundle, or starts the sync when nothing has. Both resolve once the bundle is applied and kept, or refused, with what
 * the last sync came to.
 */
interface BundleScheduler {
  start(): Promise<BundleSyncOutcome>;
  refresh(): Promise<BundleSyncOutcome>;
}

/** Throw for a Cron run whose bundle was refused or whose pull failed, so the platform records the run as failed. */
function bundleProblem(outcome: BundleSyncOutcome): string | undefined {
  if (outcome.status === 'applied' || outcome.status === 'unchanged') return undefined;
  const fallback = outcome.cacheFallback ? ', so the cached bundle serves' : '';
  if (outcome.status === 'refused') {
    return `[frontmcp/edge] Cron refresh: bundle ${outcome.bundleId}@${outcome.bundleVersion} was not applied${fallback}: ${outcome.reason}`;
  }
  const tokenCheck = outcome.tokenFailure ? ` (token check: ${outcome.tokenFailure})` : '';
  return `[frontmcp/edge] Cron refresh: the bundle pull failed${tokenCheck}${fallback}: ${outcome.reason}`;
}

/** Fails a Cron run with what went wrong at every endpoint, not only at the first. */
function assertBundlesSynced(results: ReadonlyArray<PromiseSettledResult<BundleSyncOutcome>>): void {
  const rejected = results.filter((result) => result.status === 'rejected');
  if (rejected.length === 1 && results.length === 1) throw rejected[0].reason;
  const problems = results.map((result) =>
    result.status === 'rejected'
      ? `[frontmcp/edge] Cron refresh: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`
      : bundleProblem(result.value),
  );
  const found = problems.filter((problem) => problem !== undefined);
  if (found.length > 0) throw new Error(found.join('\n'));
}

/**
 * Carries the KV cache, the push replay store and the `disablePolling` flag into
 * the skilled-openapi plugin and captures the scheduler of each endpoint's plugin
 * so {@link EdgeMcp.scheduled} can run them. A Worker has no background timers, so polling
 * is disabled and a Cron Trigger / Durable Object alarm drives refresh instead.
 */
class EdgeRefreshController {
  private readonly schedulers: BundleScheduler[] = [];
  readonly disablePolling = true;

  constructor(
    readonly cache?: EdgeBundleCacheStore,
    readonly pushReplayStore?: EdgePushReplayStore,
  ) {}

  attach(scheduler: BundleScheduler): void {
    this.schedulers.push(scheduler);
  }

  async start(): Promise<Array<PromiseSettledResult<BundleSyncOutcome>>> {
    return Promise.allSettled(this.attached().map((scheduler) => scheduler.start()));
  }

  async refresh(): Promise<Array<PromiseSettledResult<BundleSyncOutcome>>> {
    return Promise.allSettled(this.attached().map((scheduler) => scheduler.refresh()));
  }

  private attached(): BundleScheduler[] {
    if (this.schedulers.length === 0) {
      // The scope built but the skilled-openapi plugin never attached its scheduler
      // — its bundle source failed to construct (see earlier logs). Throw so the Cron run
      // surfaces as a FAILED scheduled invocation instead of silently
      // "succeeding" while the bundle stays stale forever.
      throw new Error(
        'createEdgeMcp(managed): no bundle source attached — the skilled-openapi plugin failed to construct it; Cron refresh cannot run.',
      );
    }
    return this.schedulers;
  }
}

/**
 * Resolve the configured cache against the per-request `env`. A factory form
 * (`(env) => store`) is how a CF KV binding — which lives on `env`, not in
 * module scope — becomes a cache; a plain store is passed through unchanged.
 */
function resolveCache(
  cache: EdgeBundleCacheStore | EdgeBundleCacheFactory | undefined,
  env: unknown,
): EdgeBundleCacheStore | undefined {
  if (!cache) return undefined;
  return typeof cache === 'function' ? cache(env) : cache;
}

let envBridged = false;
/**
 * Bridge the Worker `env` (vars + secrets) into `process.env` once, so
 * FrontMCP's `getEnv()` — which reads `process.env` — sees configuration the
 * flow needs at runtime (e.g. `MCP_SESSION_SECRET` for session-id encryption,
 * auth provider settings). On Cloudflare these live on the per-request `env`,
 * not `process.env`; without this the `http:request` flow's `session:verify`
 * stage throws `SessionSecretRequiredError` on a production isolate. Only copies
 * string values that aren't already set, so wrangler `[vars]`/secrets win
 * without clobbering anything pre-existing.
 */
function bridgeEnvToProcessEnv(env: unknown): void {
  setWorkerBindings(env);
  if (envBridged || !env || typeof env !== 'object') return;
  const proc = (globalThis as { process?: { env?: Record<string, string> } }).process;
  if (!proc?.env) return;
  for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
    if (typeof value === 'string' && proc.env[key] === undefined) proc.env[key] = value;
  }
  envBridged = true;
}

/** The plain FrontMCP config the SDK accepts (same shape `@FrontMcp(...)` takes). */
type BaseConfig = Parameters<typeof FrontMcpInstance.createForGraph>[0];

/**
 * Config accepted by {@link createEdgeMcp} — the FrontMCP config plus an
 * optional `managed` block for the auto-updating skilled-openapi path.
 */
export type EdgeMcpConfig = BaseConfig & {
  /**
   * Managed mode — pull an auto-updating skilled-openapi bundle from a SaaS
   * endpoint, through `@frontmcp/plugin-skilled-openapi` (an optional peer, loaded by `managed.loadPlugin`).
   */
  managed?: ManagedEdgeOptions;
  /**
   * Enable **stateful MCP sessions** via a Cloudflare Durable Object, so the
   * Streamable HTTP standalone GET notification stream stays open across
   * requests and a `tools/call`'s notifications reach it (the stateless worker
   * can't do this). Export the returned {@link EdgeMcp.SessionDurableObject} and
   * bind it in `wrangler.toml` under this `binding` name (default
   * `FRONTMCP_SESSIONS`). When omitted, the worker is stateless.
   */
  sessions?: { binding?: string };
  /**
   * Do the work that **no request starts**, each time a Cron Trigger calls {@link EdgeMcp.scheduled}: the server's
   * duties, the runs of scheduled workflows (with `runs`), the webhook deliveries of events that are due again, expired
   * event subscriptions, and job runs whose isolate stopped. Write the trigger into `wrangler.toml` as
   * `[triggers] crons = ["* * * * *"]`, with the expression of `clock.cron`. `clock.store` names the D1 database or
   * Durable Object that keeps which work was taken. When omitted, that work waits for a request, and duties and
   * scheduled workflows don't run.
   */
  clock?: EdgeClockOptions;
  /**
   * Run **background tasks, jobs and workflows**, each run in a Durable Object of its own, as a Worker ends with its
   * answer. Export the returned {@link EdgeMcp.RunDurableObject} and bind it in `wrangler.toml` under this `binding`
   * name (default `FRONTMCP_RUNS`). Needs `tasks.storage` or `jobs.store` in D1 or a Durable Object, and
   * `MCP_SESSION_SECRET`. A run takes at most 14 minutes. When omitted, nothing runs in the background.
   */
  runs?: { binding?: string };
  /**
   * Tell clients on the streams they have open what happens in **other isolates and Durable Objects**: that a resource
   * or the list of resources changed, and to the clients of `sessions` the status, progress and log lines of the
   * background tasks (`runs`) they started. Export the returned {@link EdgeMcp.HubDurableObject} and bind it in
   * `wrangler.toml` under this `binding` name (default `FRONTMCP_HUB`). When omitted, a client hears of what happens in
   * the isolate its stream is open in.
   */
  notifications?: { binding?: string };
  /**
   * Enable a **KV-backed skill search-index cache** for fast cold starts. The
   * built TF-IDF/BM25 index (embeddings + IDF model) is persisted to a Cloudflare
   * KV namespace keyed by a content hash of the indexed skills, so a cold start
   * restores it instead of recomputing the whole corpus. Bind a KV namespace in
   * `wrangler.toml` under this `binding` name (default `FRONTMCP_SKILL_INDEX`).
   *
   * Accepts either a `{ binding }` (resolved from `env` at request time) or a
   * ready factory `(env) => SkillIndexCache | undefined`. When omitted, or when
   * the binding is absent on `env`, the index is rebuilt each cold start.
   */
  skillIndex?: { binding?: string; ttlSeconds?: number } | EdgeSkillIndexCacheFactory;
};

// The Scope shape `createServerFetchHandler` expects (not re-exported from the SDK
// root; derived to avoid widening the SDK's public surface).
type Scope = Parameters<typeof createServerFetchHandler>[0];

/** A built server, and the scope that sessions and the health probes belong to. */
interface BuiltServer {
  instance: FrontMcpInstance;
  primaryScope: Scope;
  controller?: EdgeRefreshController;
}

/** Runs the steps after an instance is built. When one fails, the instance is released: the next request builds another. */
function finishStart<T>(instance: FrontMcpInstance, steps: () => Promise<T>): Promise<T> {
  return steps().catch((error: unknown) => instance.releaseFailedStart(error));
}

/** Default DurableObject binding name when `sessions` is enabled without an explicit one. */
const DEFAULT_SESSION_BINDING = 'FRONTMCP_SESSIONS';

/** Default KV binding name for the skill search-index cache. */
const DEFAULT_SKILL_INDEX_BINDING = 'FRONTMCP_SKILL_INDEX';

/** Resolve the skill-index cache (factory form or `{ binding }`) against `env`. */
function resolveSkillIndexCache(config: EdgeMcpConfig, env: unknown): SkillIndexCache | undefined {
  const cfg = config.skillIndex;
  if (!cfg) return undefined;
  if (typeof cfg === 'function') return cfg(env);
  const factory = kvSkillIndexCacheFromEnv(
    cfg.binding ?? DEFAULT_SKILL_INDEX_BINDING,
    cfg.ttlSeconds != null ? { expirationTtl: cfg.ttlSeconds } : undefined,
  );
  return factory(env);
}

/**
 * Attach the KV skill-index cache to the scope's skill registry and warm it
 * (restore-from-KV or build-and-persist) so the first search is fast and future
 * cold starts skip the rebuild. Best-effort: a missing binding / cache failure
 * degrades to an on-demand rebuild and never blocks boot.
 */
async function wireSkillIndexCache(scope: Scope, config: EdgeMcpConfig, env: unknown): Promise<void> {
  const cache = resolveSkillIndexCache(config, env);
  if (!cache) return;
  const skills = (
    scope as { skills?: { setIndexCache?: (c: SkillIndexCache) => void; warmIndex?: () => Promise<void> } }
  ).skills;
  if (typeof skills?.setIndexCache !== 'function' || typeof skills.warmIndex !== 'function') return;
  skills.setIndexCache(cache);
  try {
    await skills.warmIndex();
  } catch {
    // A warm failure (e.g. KV hiccup) must not brick boot — search rebuilds lazily.
  }
}

/** An edge module: `export default createEdgeMcp(config)`. */
export interface EdgeMcp {
  fetch: (request: Request, env?: unknown, ctx?: unknown) => Promise<Response>;
  /**
   * Cloudflare **Cron Trigger** entrypoint — present only in managed mode and with `clock`.
   * Wire a `[triggers] crons = ["*&#47;5 * * * *"]` in `wrangler.toml` and
   * the runtime calls this on schedule; it pulls a fresh bundle and hot-swaps
   * it (Workers have no background timers, so this replaces internal polling).
   * It throws, so the run counts as failed, when the bundle it pulled is
   * refused or the pull fails, also when the cached bundle serves instead.
   *
   * With `clock`, it does the work that is due, and throws when some of it failed. In managed mode, only the
   * trigger with the expression of `clock.cron` does that, and every other one pulls the bundle.
   */
  scheduled?: (event?: unknown, env?: unknown, ctx?: unknown) => Promise<void>;
  /**
   * The **Durable Object class** for stateful sessions. Always present; re-export
   * it from the worker entry and bind it in `wrangler.toml` (with a migration)
   * to enable stateful sessions:
   *
   * ```ts
   * const mcp = createEdgeMcp({ ..., sessions: {} });
   * export default mcp;
   * export const FrontMcpSession = mcp.SessionDurableObject;
   * ```
   */
  SessionDurableObject: new (state: unknown, env: unknown) => { fetch(request: Request): Promise<Response> };
  /**
   * The **Durable Object class** of the background runs, with `runs`. Re-export it from the worker entry and bind it
   * in `wrangler.toml` (with a migration):
   *
   * ```ts
   * const mcp = createEdgeMcp({ ..., runs: {} });
   * export default mcp;
   * export const FrontMcpRun = mcp.RunDurableObject;
   * ```
   */
  RunDurableObject: ReturnType<typeof createEdgeRunDurableObject>;
  /**
   * The **Durable Object class** that keeps the push tokens' `jti`s, with
   * `managed.enableWebhook`. Re-export it from the worker entry and bind it under
   * `managed.pushReplay.binding` (default `FRONTMCP_PUSH_REPLAY`).
   */
  PushReplayDurableObject: typeof PushReplayDurableObject;
  /**
   * The **Durable Object class** of the `cloudflare-durable-object` store (rate limits, tasks, credentials, auth
   * state). Re-export it from the worker entry and bind it under the store's binding (default `FRONTMCP_STORE`).
   */
  StorageDurableObject: typeof StorageDurableObject;
  /**
   * The **Durable Object class** that carries changes between open streams, with `notifications`. Re-export it from the
   * worker entry and bind it in `wrangler.toml` (with a migration).
   */
  HubDurableObject: typeof HubDurableObject;
}

/**
 * Build an edge module (`{ fetch }`) from a FrontMCP config.
 *
 * The FrontMCP scope is built **lazily on the first request** and memoized —
 * V8 isolates forbid timers / random / I-O at module-eval (global) scope, and
 * scope initialization legitimately does those; deferring to the first `fetch`
 * runs that work inside a request context, where it is allowed.
 *
 * The startup checks the config's metadata settles run here, at module
 * evaluation: an `approval` or `featureFlag` field no plugin in the config
 * enforces, or `authorities` without the `authorities` option, throws
 * (`UnenforcedMetadataError`, `AuthConfigurationError`) as `createDirect()`
 * would, so such a worker fails to deploy. The remaining checks run when the
 * scope is built, and fail that request.
 *
 * Each request's `env` is recorded with `setWorkerBindings()`, so the stores named by their binding
 * (`cloudflare-kv`, `cloudflare-d1`, `cloudflare-durable-object`) find it.
 */
export function createEdgeMcp(config: EdgeMcpConfig): EdgeMcp {
  // A misconfigured server fails where it is created, not on its first request.
  assertStaticStartupConfig(config);
  if (config.managed && typeof config.managed.loadPlugin !== 'function') {
    throw new Error(`createEdgeMcp(managed): ${LOAD_PLUGIN_HINT} (BC2-165)`);
  }

  // In managed mode a controller carries the KV cache + `disablePolling` into
  // the plugin and captures the plugin's scheduler for Cron runs. It's
  // created inside `build(env)` — not here — because the cache may be a factory
  // that resolves a binding from the per-request `env` (CF bindings don't exist
  // at module-eval). Each server has its own; a Cron run refreshes the one that serves.
  const { clock: clockOptions } = config;
  const newClock = () => clockOptions && new ServerClock(clockOptions);
  const clock = newClock();

  const runsBinding = config.runs?.binding ?? DEFAULT_RUNS_BINDING;
  const backgroundRuns = config.runs && createEdgeRunHost(runsBinding);
  const changeHub = config.notifications && createEdgeChangeHub(config.notifications.binding ?? DEFAULT_HUB_BINDING);

  // `env` from the first request (fetch or scheduled) is what buildServer() uses
  // to resolve the cache; the handler is built once (see `server` below), so it
  // runs once. `buildServer` is ALSO called by the Durable Objects (in their own
  // isolates) to build local scopes.
  const buildServer = async (env: unknown, host: GraphHostOptions): Promise<BuiltServer> => {
    assertExplicitAuth(config);
    const {
      managed,
      sessions: _sessions,
      runs: _runs,
      notifications: _notifications,
      skillIndex: _skillIndex,
      clock: _clock,
      ...rest
    } = config;
    // The edge serves via the web-fetch handler, NOT an HTTP listen server, so
    // tell the scope `serve: false`. That selects the no-op `FrontMcpServer`
    // provider instead of `FrontMcpServerInstance` — which would otherwise be
    // eagerly constructed during scope build and pull in the Node Express host
    // (not worker-safe). The web-fetch handler doesn't need it.
    const base = { ...rest, serve: false } as BaseConfig;
    applyProductionThrottle(base);
    let frontmcpConfig = base;
    let controller: EdgeRefreshController | undefined;

    if (managed) {
      controller = new EdgeRefreshController(
        resolveCache(managed.cache, env),
        managed.enableWebhook
          ? resolvePushReplayStore(managed.pushReplay, env, `push-jti:${managed.expectedAudience}`)
          : undefined,
      );
      // Wire the skilled-openapi plugin (SaaS source) so the bundle is pulled on boot and auto-refreshed. The app's
      // own import() in managed.loadPlugin keeps the plugin out of every other Worker's bundle (#1623).
      const SkilledOpenApiPlugin = await loadSkilledOpenApiPlugin(managed);
      const plugin = SkilledOpenApiPlugin.init(buildManagedOpenApiPluginOptions(managed));
      const existingPlugins = ((base as { plugins?: unknown[] }).plugins ?? []) as unknown[];
      // Provide the controller under the well-known token. Config-level
      // providers register (and instantiate) before plugin dynamicProviders, so
      // the plugin's bundle-source factory sees it — supplying the KV cache +
      // `disablePolling` and attaching its scheduler back onto the controller.
      const existingProviders = ((base as { providers?: unknown[] }).providers ?? []) as unknown[];
      frontmcpConfig = {
        ...base,
        plugins: [...existingPlugins, plugin],
        providers: [
          ...existingProviders,
          { name: 'edge:skilled-openapi-runtime-deps', provide: RUNTIME_DEPS_TOKEN, useValue: controller },
        ],
      } as BaseConfig;
    }

    const instance = await FrontMcpInstance.createForGraph(frontmcpConfig, { ...host, backgroundRuns, changeHub });
    return finishStart(instance, async () => {
      const primaryScope = instance.getPrimaryScope() as Scope | undefined;
      if (!primaryScope) {
        throw new Error('createEdgeMcp: the config produced no scope — declare an app/tool or `managed`.');
      }
      // Fast cold start: restore (or build + persist) the skill search index from
      // KV before the handler serves traffic. Runs for the worker isolate AND each
      // session Durable Object isolate (both call buildServer), all sharing one KV.
      await wireSkillIndexCache(primaryScope, config, env);
      await instance.emitProvidersReady();
      return { instance, primaryScope, controller };
    });
  };
  const buildScope = async (env: unknown, host: GraphHostOptions): Promise<Scope> =>
    (await buildServer(env, host)).primaryScope;

  // Stateful sessions (Durable Object): when configured, MCP requests are routed
  // to a per-session DO so the GET notification stream + server push work. The
  // router falls back to stateless handling if the binding isn't bound in `env`.
  const sessionsBinding = config.sessions && (config.sessions.binding ?? DEFAULT_SESSION_BINDING);
  const sessionRouter = sessionsBinding ? createEdgeSessionRouter(sessionsBinding) : undefined;
  const newSessionMessages = () =>
    config.notifications && sessionsBinding ? createEdgeSessionMessageSender(sessionsBinding) : undefined;
  const notice = noticeWithoutNotifications(config);

  const build = async (env: unknown) => {
    const { instance, primaryScope, controller } = await buildServer(env, { clock });
    return finishStart(instance, async () => {
      if (notice) primaryScope.logger.info(notice);
      const metricsService = await instance.createMetricsService();
      const metricsConfig = instance.config.metrics;
      const withoutSessions = warningWithoutSessionObjects(env, sessionsBinding);
      if (withoutSessions) primaryScope.logger.warn(withoutSessions);
      await reportEdgeStartup(instance, 'a Worker (createEdgeMcp)', !!sessionsBinding && !withoutSessions);
      // Every scope is served at its own path, as `createFetchHandler()` serves it. The
      // sessionRouter (if any) routes the primary scope's MCP requests to the Durable Object.
      const handler = createServerFetchHandler(primaryScope, instance.getScopes() as Scope[], {
        ...(metricsService && metricsConfig && { metrics: { service: metricsService, config: metricsConfig } }),
        ...(sessionRouter && { sessionRouter }),
      });
      return { handler, controller };
    });
  };

  // Build (once) on the first request, resolving the cache from that request's
  // `env`. A FAILED build is kept and refuses requests until its retry delay
  // passes (1 s, doubling up to 60 s); the first request or cron after that
  // retries, so a transient blip during the boot pull doesn't permanently brick
  // the worker and a permanent fault isn't rebuilt by every request (a
  // request-handler error, by contrast, is per-request and does not invalidate
  // the built scope).
  const server = createDeferredServerBuild(build, {
    onFailure: (error) =>
      logStartFailure(
        '[frontmcp/edge] The server failed to start; requests are refused until a retry succeeds.',
        error,
      ),
  });
  let serverBuilt = false;
  const ensureServer = async (env: unknown, ctx: unknown) => {
    const built = await runCancellable(ctx as FetchHandlerCtx | undefined, () => server.get(env));
    serverBuilt = true;
    return built;
  };

  const mcp: EdgeMcp = {
    async fetch(request: Request, env?: unknown, ctx?: unknown): Promise<Response> {
      bridgeEnvToProcessEnv(env);
      let handler: WebFetchHandler;
      try {
        ({ handler } = await ensureServer(env, ctx));
      } catch (error) {
        // A failed build is answered, never thrown to the platform (whose own 500 says nothing):
        // a configuration fault as 500 `server_misconfigured`, anything else as 503
        // `server_unavailable` with `Retry-After`.
        return startupFailureResponse(error, server.retryAfterSeconds());
      }
      // Forward the Worker ExecutionContext (for `waitUntil` on SSE bodies) and
      // `env` (so the session router can resolve its Durable Object binding).
      // Deno and Bun call `fetch(request, info | server)`: that second argument is where the handler reads the peer IP.
      const platformCtx = ctx ?? (isDenoOrBunRuntime() ? env : undefined);
      return handler(request, platformCtx as FetchHandlerCtx | undefined, env);
    },
    // The DO builds its own session-local scope (in its isolate) via buildScope,
    // and bridges `env`→`process.env` the same way the worker does.
    // The clock of a Durable Object never ticks: the Worker's does the work of all of them.
    SessionDurableObject: createEdgeSessionDurableObject(
      (env) => buildScope(env, { clock: newClock() }),
      bridgeEnvToProcessEnv,
    ),
    RunDurableObject: createEdgeRunDurableObject(
      runsBinding,
      async (env) => {
        const { instance } = await buildServer(env, { clock: newClock(), sessionMessages: newSessionMessages() });
        return instance.getScopes() as Scope[];
      },
      bridgeEnvToProcessEnv,
    ),
    PushReplayDurableObject,
    StorageDurableObject,
    HubDurableObject,
  };

  if (config.managed || clock) {
    mcp.scheduled = async (event?: unknown, env?: unknown, ctx?: unknown): Promise<void> => {
      bridgeEnvToProcessEnv(env);
      const { cron } = Object(event) as { cron?: unknown };
      if (clock && (!config.managed || cron === (clockOptions?.cron ?? DEFAULT_CLOCK_CRON))) {
        await ensureServer(env, ctx);
        return runCancellable(ctx as FetchHandlerCtx | undefined, () => clock.tick(env));
      }
      // Ensure the scope is built (which resolves the cache from `env` and
      // attaches the plugin's scheduler to the controller), then pull + hot-swap.
      // A run that builds it only starts the bundle sync: its first pull is this run's pull.
      const buildsServer = !serverBuilt;
      const { controller } = await ensureServer(env, ctx);
      const outcomes = await runCancellable(ctx as FetchHandlerCtx | undefined, () =>
        buildsServer ? controller?.start() : controller?.refresh(),
      );
      if (outcomes) assertBundlesSynced(outcomes);
    };
  }

  return mcp;
}
