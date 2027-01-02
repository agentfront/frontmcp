import type { AuthProvidersVaultOptions } from '@frontmcp/auth';
import { authProvidersVaultOptionsSchema } from '@frontmcp/auth/schemas';
import { guardConfigSchema, type GuardConfig } from '@frontmcp/guard';
import { internalZ as z } from '@frontmcp/lazy-zod';
import type { StorageConfig } from '@frontmcp/utils';

import type { ServerManifest } from '../../manifest/server-manifest.schema';
import { containerHandleOf } from '../../provider/container-handle';
import type { FrontMcpContainer } from '../../provider/create-container';
import { MAX_CONCURRENT_TASKS_PER_SESSION, type TaskListSource } from '../../task/task.types';
import type {
  AdapterType,
  AppType,
  FlowType,
  PluginType,
  ProviderType,
  ResourceType,
  SkillType,
  ToolType,
} from '../interfaces';
import {
  annotatedFrontMcpAdaptersSchema,
  annotatedFrontMcpAppSchema,
  annotatedFrontMcpFlowsSchema,
  annotatedFrontMcpPluginsSchema,
  annotatedFrontMcpProvidersSchema,
  annotatedFrontMcpResourcesSchema,
  annotatedFrontMcpSkillsSchema,
  annotatedFrontMcpToolsSchema,
} from '../schemas';
import {
  authOptionsSchema,
  clientProfilesOptionsSchema,
  devtoolsOptionsSchema,
  elicitationOptionsSchema,
  extAppsOptionsSchema,
  healthOptionsSchema,
  httpOptionsSchema,
  instructionsBudgetOptionsSchema,
  lifecycleOptionsSchema,
  loggingOptionsSchema,
  mcpRegistryOptionsSchema,
  metricsOptionsSchema,
  observabilityOptionsSchema,
  offloadOptionsSchema,
  outboundFetchOptionsSchema,
  paginationOptionsSchema,
  pubsubOptionsSchema,
  redisOptionsSchema,
  serverInfoOptionsSchema,
  skillsConfigOptionsSchema,
  sqliteOptionsSchema,
  transportOptionsSchema,
  type AuthOptions,
  type AuthOptionsInput,
  type ClientProfilesOptionsInput,
  type DevtoolsOptionsInput,
  type ElicitationOptionsInput,
  type ExtAppsOptionsInput,
  type HealthOptionsInput,
  type HttpOptionsInput,
  type InstructionsBudgetOptionsInput,
  type LifecycleOptionsInput,
  type LoggingOptionsInput,
  type McpRegistryOptionsInput,
  type MetricsOptionsInput,
  type ObservabilityOptionsInterface,
  type OffloadOptionsInput,
  type OutboundFetchOptionsInput,
  type PaginationOptions,
  type PaginationOptionsInput,
  type PubsubOptionsInput,
  type RawZodShape,
  type RedisOptionsInput,
  type ServerInfoOptions,
  type SkillsConfigOptionsInput,
  type SqliteOptionsInput,
  type TransportOptionsInput,
} from '../types';
import { packageLoaderSchema, type PackageLoader } from './app.metadata';
import { channelsConfigSchema, type ChannelsConfigInput } from './channel.metadata';
import { type EnabledResolver } from './enabled.metadata';
import { eventsConfigSchema, type EventsConfigOptions } from './event.metadata';
import { filesOptionsSchema, type FilesOptions } from './files.metadata';
import { idempotencyOptionsSchema, type IdempotencyOptions } from './idempotency.metadata';
import { inputPolicySchema, type InputPolicy } from './input-policy';
import { MAX_JOB_TIMER_MS, timerLimitMessage } from './job.metadata';
import { outputPolicySchema, type OutputPolicy } from './output-policy';
import { parseShapes } from './parse-shapes';
import { sharedStoreOrMemorySchema, type CloudflareStoreOptions } from './shared-store.metadata';
import type { WidgetServingMode } from './tool-ui.metadata';
import { widgetServingModeSchema } from './ui-serving-mode';

/** `container`: a container `createContainer()` made, kept as it is. */
const containerOptionSchema = z.custom<FrontMcpContainer>((value) => containerHandleOf(value) !== undefined, {
  message: 'container must be a container createContainer() made',
});

export interface FrontMcpBaseMetadata {
  info: ServerInfoOptions;
  apps: AppType[];
  http?: HttpOptionsInput;
  logging?: LoggingOptionsInput;

  serve?: boolean; // default to true

  /**
   * Directory of the source file that declared this `@FrontMcp` class, captured
   * automatically at decoration time (no `fileURLToPath` needed). Anchors
   * relative file paths in the server config — notably `auth.ui[slot]` for the
   * multi-app scope. `undefined` when the call-site couldn't be determined (the
   * registry then falls back to `process.cwd()`). Internal; do not set manually.
   *
   * @internal
   */
  __sourceDir?: string;

  /**
   * Server-level instructions surfaced through the MCP `initialize` response.
   *
   * The MCP `InitializeResult.instructions` field lets the server hand the
   * client a "system prompt" describing how to use available capabilities.
   * FrontMCP merges this string with channel hints and (optionally) bundle
   * skill instructions per `skillsConfig.injectInstructions`.
   *
   * Keep this short — clients typically include it verbatim in the model
   * context window. The full skill catalog is exposed via the SEP-2640
   * `skills/list` request and `skill://{skillPath}/SKILL.md`
   * resources, or the `frontmcp/skills/search` and `frontmcp/skills/load` MCP extension
   * methods when `skillsConfig.mcpResources` is false.
   *
   * @see `skillsConfig.injectInstructions` for the merge policy. Note that
   *   `'replace'` falls back to `'append'` semantics when `instructions` is
   *   empty/undefined so a misconfigured server doesn't silently drop the
   *   catalog and channel hints.
   */
  instructions?: string;

  /**
   * Size limits, in characters, for the `initialize` instructions and each tool's `description`. Some clients copy
   * the instructions into every tool's description. Over a limit, the server logs a warning at startup and
   * `frontmcp build` reports it in its manifest lint (an error with `--strict-lint`). `false` turns both off.
   *
   * @default { instructions: 1024, toolDescription: 1024 }
   */
  instructionsBudget?: InstructionsBudgetOptionsInput;

  /**
   * The `frontmcp.manifest.json` the server's lazy apps (`apps: [{ name, lazy }]`) are listed from until their first
   * call: its path, or the manifest itself (a Worker or browser build imports it). By default the server reads the
   * one next to its entry script, where `frontmcp build` writes it.
   */
  manifest?: string | ServerManifest;

  /**
   * Maps the server's tools, resources, resource templates and prompts to their `enabled` switch in one place, by
   * kind, name or URI, instead of on each decorator. Called once per entry; `undefined` leaves the entry to its own
   * `enabled`. An entry is on only when its own `enabled` and this answer are both on.
   *
   * @example
   * ```typescript
   * enabled: (entry) => features.sourceFor(entry.name), // an EnabledSource, or undefined
   * ```
   */
  enabled?: EnabledResolver;

  /**
   * Shared storage configuration
   * Used by transport persistence and auth token storage.
   * Supports Redis and Upstash providers.
   */
  redis?: RedisOptionsInput;

  /**
   * Pub/Sub configuration (Redis-only)
   * Required for resource subscriptions when using Upstash for sessions.
   * Falls back to `redis` config if not specified and redis is configured with Redis provider.
   */
  pubsub?: PubsubOptionsInput;

  /**
   * Transport and session lifecycle configuration
   * Controls transport protocols, session management, and persistence
   * @default {} (all transport options use their schema defaults)
   */
  transport?: TransportOptionsInput; // Optional in input, but always defined in output

  /** Removed in 2.0 (BC2-053): use `transport.protocol` and `transport.platformDetection`. */
  session?: never;

  /**
   * Providers every app of the server can inject. Each is one instance for the whole server: it is built once, before
   * any endpoint, and every endpoint (the root, each `standalone` app, each app of `splitByApp`) uses it. Its
   * `onBootstrap()` runs once before the endpoints are built, `onReady()` once after all of them, and `onShutdown()`
   * once after every endpoint has stopped; a `@Duty` or `@Worker` takes one lease for the server.
   *
   * A provider marked `perEndpoint: true` is built once per endpoint instead, and may inject the endpoint's own tokens
   * (`ScopeEntry`, `FrontMcpContextStorage`, `EventPublisher`, ...); a shared provider that injects one fails startup.
   * A provider with `scope: ProviderScope.CONTEXT` is still built for each request.
   */
  providers?: ProviderType[];

  /**
   * The credential providers `this.authProviders` reads and `@Tool({ authProviders })` names: each one's `name`,
   * `scope` (`'global'`, `'user'` or `'session'`), `loading` and the `factory` that acquires its credential.
   */
  authProvidersVault?: AuthProvidersVaultOptions;

  /**
   * Provider lifecycle settings: how long each provider's `onShutdown()` may run.
   * @default { shutdownHookTimeoutMs: 3000 }
   */
  lifecycle?: LifecycleOptionsInput;

  /**
   * 2.0 behaviours to turn on now. The 1.15 flags that 2.0 made the behaviour (`builtInHost`, `reservedClaims`,
   * `finalizeHookAnswers`, `uniqueFlowNames`, `finalizeAfterStream`, `strictAvailableWhen`, `uniqueEntryNames`,
   * `strictThrottleStorage`) are no longer accepted: a key FrontMCP does not know logs one warning naming its entry
   * in `BREAKING_CHANGES.v2.md`.
   */
  future?: FutureOptions;

  /**
   * A container `createContainer()` made, which the server starts on: each provider the container built (its
   * server-level providers, and the own providers of its apps) is used as it is instead of being built again, and the
   * container's other server-level providers are added to `providers`. The first server that serves runs their
   * `onReady()`, and starts their `@Duty` and `@Worker` work unless the container did (`runBackground`); their
   * `onShutdown()` runs once neither the container nor a server on it holds them. A disposed container is refused.
   */
  container?: FrontMcpContainer;

  /**
   * The worker-thread pool that runs `this.offload()` calls and the reads of `worker: true` resources (Node only).
   * @default { budgetMs: 30000, idleTimeoutMs: 30000, env: ['NODE_ENV'] }
   */
  offload?: OffloadOptionsInput;

  /**
   * Development aids: `hookTrace` adds the hooks a call ran to its answer's `_meta['frontmcp/trace']` (it adds no key
   * when no hook ran).
   * @default { hookTrace: true } when NODE_ENV is 'development', {} otherwise
   */
  devtools?: DevtoolsOptionsInput;

  /**
   * Shared tools that are available to all apps, in every scope (each `splitByApp` or standalone app's too).
   * These are merged (additively) with app-specific tools; one named like an app's tool is listed as `server:<name>`.
   */
  tools?: ToolType[];

  /**
   * Shared resources and resource templates that are available to all apps, in every scope.
   * These are merged (additively) with app-specific resources.
   */
  resources?: ResourceType[];

  /**
   * Shared skills that are available to all apps.
   * These are merged (additively) with app-specific skills.
   */
  skills?: SkillType[];

  /**
   * Server-level plugins that are instantiated per scope.
   * Each scope gets its own instance of these plugins.
   * These plugins have server-wide access (can see all apps in scope).
   */
  plugins?: PluginType[];

  /**
   * Server-level adapters (e.g. `OpenapiAdapter.init({ ... })`). The tools, resources and prompts each
   * adapter fetches are served by every app, like the entries of a server-level plugin. Each scope (a
   * standalone or `splitByApp` app gets its own) builds its own adapter from an `init()` record and runs
   * its `fetch()`; a hand-written `{ provide, useValue }` record is one adapter that every scope shares.
   */
  adapters?: AdapterType[];

  /**
   * `@Flow` classes every scope registers at startup, after the built-in flows, with the server's providers. A flow
   * with `middleware` is mounted on the HTTP server. Run one with `scope.runFlow(name, input)`; a name another flow
   * took fails startup with `FlowNameConflictError`. `@App({ flows })` registers a flow with that app's providers.
   */
  flows?: FlowType[];

  /**
   * Pagination configuration for list operations.
   * Currently only tool list pagination is supported (tools/list endpoint). The config `@FrontMcp()` takes
   * ({@link FrontMcpMetadataInput}) may leave fields out: `{ tools: { mode: 'auto' } }` pages 40 tools at a time
   * past 40 tools.
   */
  pagination?: PaginationOptions;

  /**
   * What `this.fetch()` adds to upstream requests. By default neither the caller's
   * access token nor its `x-frontmcp-*` headers leave this server.
   */
  fetch?: OutboundFetchOptionsInput;

  /**
   * What a production server that serves HTTP does about the state it keeps in memory (sessions, sign-ins, rate-limit
   * counts, tasks, credentials, plugin stores), which a restart loses and a second instance does not see: `'warn'`
   * lists the stores once at startup, `'acknowledged'` keeps memory without the warning, `'error'` refuses to start.
   * @default { memory: 'warn' }
   */
  storage?: { memory?: 'warn' | 'acknowledged' | 'error' };

  /**
   * Elicitation configuration.
   * Controls whether tools can request interactive user input during execution.
   * When enabled, tool output schemas are extended to include elicitation fallback response type.
   * @default { enabled: false }
   */
  elicitation?: ElicitationOptionsInput;

  /**
   * Skills HTTP endpoints configuration.
   * Controls exposure of skills via HTTP endpoints for multi-agent architectures.
   *
   * When enabled, provides:
   * - GET /llm.txt - Compact skill summaries
   * - GET /llm_full.txt - Full skills with instructions and tool schemas
   * - GET /skills - JSON API for listing/searching skills
   * - GET /skills/{id} - Load specific skill by ID
   *
   * @default { enabled: false }
   *
   * @example Enable skills HTTP endpoints
   * ```typescript
   * skillsConfig: { enabled: true }
   * ```
   *
   * @example HTTP-only (disable MCP resources)
   * ```typescript
   * skillsConfig: {
   *   enabled: true,
   *   mcpResources: false,  // No skill:// MCP resources
   * }
   * ```
   */
  skillsConfig?: SkillsConfigOptionsInput;

  /**
   * MCP Apps (ext-apps) configuration.
   * Controls handling of ext-apps widget-to-host communication over HTTP transport.
   *
   * When enabled, the HTTP transport will route the `ui/*` JSON-RPC methods
   * a widget sends (ui/initialize, ui/open-link, etc.) and its
   * `notifications/message` through session validation and the
   * ExtAppsMessageHandler. A widget calls a tool with the standard
   * `tools/call`, which runs as any MCP request. The earlier names
   * ui/callServerTool, ui/openLink, ui/setDisplayMode, ui/updateModelContext,
   * ui/log and ui/close are still accepted.
   *
   * ## Host Capabilities
   *
   * Host capabilities advertise what features the server supports to widgets:
   *
   * | Capability           | Description                                      | Default |
   * |---------------------|--------------------------------------------------|---------|
   * | `serverToolProxy`   | Allow widgets to call MCP tools via the earlier ui/callServerTool | `true`  |
   * | `logging`           | Allow widgets to send logs via notifications/message (or ui/log) | `true`  |
   * | `openLink`          | Allow widgets to request URL opening via ui/open-link (or ui/openLink) | `false` |
   * | `modelContextUpdate`| Allow widgets to update model context via ui/update-model-context (or ui/updateModelContext) | `false` |
   * | `widgetTools`       | Allow widgets to register/unregister tools dynamically (ui/registerTool, ui/unregisterTool: FrontMCP extensions) | `false` |
   * | `displayModes`      | Display modes ui/request-display-mode may ask for: 'inline', 'fullscreen', 'pip' | `undefined` |
   *
   * @default { enabled: true, hostCapabilities: { serverToolProxy: true, logging: true } }
   *
   * @example Enable ext-apps with default capabilities
   * ```typescript
   * extApps: { enabled: true }
   * ```
   *
   * @example Configure all host capabilities
   * ```typescript
   * extApps: {
   *   enabled: true,
   *   hostCapabilities: {
   *     serverToolProxy: true,    // Widgets can call MCP tools
   *     logging: true,            // Widgets can send logs
   *     openLink: true,           // Widgets can request URL opening
   *     modelContextUpdate: true, // Widgets can update model context
   *     widgetTools: true,        // Widgets can register dynamic tools
   *     displayModes: ['inline', 'fullscreen', 'pip'],
   *   },
   * }
   * ```
   *
   * @example Disable ext-apps
   * ```typescript
   * extApps: { enabled: false }
   * ```
   */
  extApps?: ExtAppsOptionsInput;

  /**
   * SQLite storage configuration for local-only deployments.
   * Provides session, elicitation, and event persistence without Redis.
   * Used by the Unix socket daemon mode and other local runtimes.
   */
  sqlite?: SqliteOptionsInput;

  /**
   * Default package loader config for all npm/esm apps.
   * Individual apps can override this via `packageConfig.loader`.
   */
  loader?: PackageLoader;

  /**
   * UI rendering configuration: CDN overrides for widget import resolution, and server-wide
   * defaults for the tools' `ui` (`escapeStringResults`, `servingMode`).
   *
   * @example Override @frontmcp/ui to load from local dev server
   * ```typescript
   * ui: {
   *   cdnOverrides: {
   *     '@frontmcp/ui': 'http://localhost:5173/@frontmcp/ui',
   *   },
   * }
   * ```
   */
  ui?: {
    cdnOverrides?: Record<string, string>;
    /**
     * Default for each tool's `ui.escapeStringResults`: HTML-escape plain strings returned by
     * template functions, while `ctx.helpers.html` / `trustedHtml` results stay markup.
     * Unset is the default since 1.9.2 (strings are escaped, with a one-time notice per tool when one
     * looked like markup); `false` renders strings that look like HTML as markup.
     */
    escapeStringResults?: boolean;
    /**
     * Serving mode for every tool whose `ui` does not set `servingMode` (an `@App({ ui })` default
     * overrides it for that app's tools). Same values as a tool's `ui.servingMode`; unset means
     * `'auto'`: the widget is served from its `ui://` resource, and a result brings a page only when the
     * template needs the call's data.
     *
     * @example Serve every widget's page on a route of the server
     * ```typescript
     * ui: { servingMode: 'direct-url' }
     * ```
     */
    servingMode?: WidgetServingMode;
  };

  /**
   * Output policy applied to every tool (overridable per `@App` / `@Tool`):
   *
   * - `allowNonFinite`: lets `Infinity` / `-Infinity` / `NaN` reach JSON serialization
   *   (where they become `null`). Default `false` — non-finite output throws
   *   `InvalidOutputError`, surfacing silent `JSON.stringify` corruption.
   * - `schemaMode`: how `outputSchema` is exposed in `tools/list` — `'definition'`
   *   (default) / `'description'` / `'both'` / `'none'`.
   * - `undeclaredKeys`: what `tools/call` does with keys an answer carries that its
   *   `outputSchema` does not declare — `'strip'` / `'warn'` / `'keep'` / `'fail'`. Default
   *   `'warn'` when `NODE_ENV` is `'development'`, otherwise `'strip'`.
   *
   * - `budget`: the most bytes a tool answer or a resource read may take as JSON (`maxBytes`),
   *   and which end of a list to keep (`lists`). Off unless set.
   *
   * @default { allowNonFinite: false, schemaMode: 'definition' }
   */
  output?: OutputPolicy;

  /**
   * Input policy applied to every tool (overridable per `@App` / `@Tool`):
   *
   * - `undeclaredKeys`: what `tools/call` does with argument keys a tool's `inputSchema` does not
   *   declare — `'strip'` drops them; `'warn'` drops them, logs a warning once per tool and key, and adds
   *   a text block to the answer naming them; `'fail'` refuses the call with `INVALID_INPUT`. Default
   *   `'warn'`, in every environment.
   */
  input?: InputPolicy;

  /**
   * Per-client answer shaping, keyed by a glob of the `clientInfo.name` a client sends at
   * `initialize`: whether answers carry text, `structuredContent` or both, the resource annotations
   * and the skills instructions it receives. See {@link ClientProfilesOptionsInput}.
   */
  clients?: ClientProfilesOptionsInput;

  /**
   * Where the results of `idempotent` tools are kept, and for how long: a repeated `frontmcp/idempotency-key` from the
   * same caller for the same tool and arguments gets the stored result instead of a second run.
   *
   * @example Results kept in Redis for an hour
   * ```typescript
   * idempotency: { store: { redis: { provider: 'redis', host: 'localhost' } }, ttl: 3600 }
   * ```
   */
  idempotency?: IdempotencyOptions;

  /**
   * The MCP files extension (`io.modelcontextprotocol/files`, experimental): tools take files with `fileInput()`,
   * inline or uploaded out of band, and offer files for download with `this.files.offer()`. Off by default.
   *
   * @example
   * ```typescript
   * files: { maxInlineBytes: 512 * 1024, maxFileBytes: 50 * 1024 * 1024 }
   * ```
   */
  files?: boolean | FilesOptions;

  /**
   * Jobs and workflows configuration.
   * Enables the jobs/workflows system for saved, discoverable, triggerable executions.
   *
   * @default { enabled: false }
   *
   * @example Enable jobs system
   * ```typescript
   * jobs: { enabled: true }
   * ```
   *
   * @example With Redis store
   * ```typescript
   * jobs: {
   *   enabled: true,
   *   store: { redis: { provider: 'redis', host: 'localhost' } }
   * }
   * ```
   *
   * @example Runs kept in a SQLite file, two at a time, each claiming 2 GB of free memory
   * ```typescript
   * jobs: {
   *   enabled: true,
   *   store: { sqlite: { path: '~/.my-server/jobs.db' } },
   *   admission: { concurrency: 2, memoryMb: 2_048 },
   * }
   * ```
   */
  jobs?: {
    enabled: boolean;
    /**
     * Let callers register workflows of the server's jobs at runtime (`register_workflow`, `update_workflow`). A job
     * can't be registered at runtime. Off by default — see JobsConfig.
     *
     * @default false
     */
    allowDynamicRegistration?: boolean;
    /**
     * Where runs are kept: Redis, a SQLite file the processes on one machine
     * share (`@frontmcp/storage-sqlite`), or on Cloudflare Workers a D1 database or a Durable Object
     * (`{ type: 'cloudflare-d1' }`, `{ type: 'cloudflare-durable-object' }`). Without one, the top-level `redis`
     * (unless Upstash), then the top-level `sqlite`, then memory. `false` keeps them in memory although the server
     * has a top-level `redis` or `sqlite`. A key it does not know stops the server's start.
     */
    store?:
      | false
      | (CloudflareStoreOptions & {
          redis?: RedisOptionsInput;
          sqlite?: SqliteOptionsInput & { path: string };
          keyPrefix?: string;
        });
    /**
     * How long an attempt of a job that sets no `timeout` may run, in ms, before it ends as `timed_out`;
     * 0 for no limit.
     *
     * @default 300000
     */
    defaultTimeoutMs?: number;
    /**
     * How long a run of a workflow that sets no `timeout` may run, in ms, before its running steps are aborted and
     * the run fails with `WorkflowTimeoutError`; 0 for no limit. A workflow's own `timeout` wins.
     *
     * @default 600000
     */
    defaultWorkflowTimeoutMs?: number;
    /**
     * Where the attempts of a job that sets no `runner` run: `'inline'` on the server's event loop, `'worker'` in a
     * worker thread of the offload pool, `'detached'` in a process of their own that survives a server restart
     * (Node only, from the server's entry, with a store other processes share).
     *
     * @default 'inline'
     */
    runner?: 'inline' | 'worker' | 'detached';
    /**
     * The processes of detached job and workflow runs. `boot: 'app'` boots, for each run, only the apps it needs (the
     * app that declares its job, or the workflow's and its steps' jobs'), with the server-level providers and plugins;
     * `'server'` boots the whole config. `maxRuns` bounds the detached runs this server holds at once (default twice
     * the CPUs, at least 4; with `admission.scope: 'machine'`, at most its `concurrency`) and `maxRunsPerCaller` those
     * of one caller (default 4): a call past either is refused with `JOB_RUNNER_BUSY` and starts no process.
     *
     * @default { boot: 'server' }
     */
    detached?: { boot?: 'server' | 'app'; maxRuns?: number; maxRunsPerCaller?: number };
    /**
     * Background runs of jobs and workflows that are not detached. `maxRunsPerCaller` bounds those of one caller that
     * have not ended, counted in the job store: a call past it is refused with `JOB_BACKGROUND_LIMIT`. The instances of a
     * server count together, and a server of another `info.name` on the same store counts its own. Callers without an
     * identity share one count; each webhook, event and schedule has its own. Without it there is no limit, except on a
     * Cloudflare Worker with `runs`, where each run takes a Durable Object: 16.
     */
    background?: { maxRunsPerCaller?: number };
    /**
     * When job attempts (and workflow steps) may start: at most `concurrency` at once, each claiming `memoryMb` of
     * free memory. An attempt waits up to `maxWaitMs` (default 600000) and is then refused with
     * `JOB_ADMISSION_TIMEOUT`. `scope: 'process'` (the default) counts this process's attempts; `'machine'` those of
     * every process on the machine that shares the job store, its detached runners included, which hold leases in it.
     * With `store` on D1 or a Durable Object the default is `'machine'` and `'process'` is refused: `concurrency` is
     * then the number for all isolates together, not for each one. `memoryMb` is refused on Cloudflare Workers.
     */
    admission?: {
      concurrency?: number;
      memoryMb?: number;
      maxWaitMs?: number;
      scope?: 'process' | 'machine';
    };
  };

  /**
   * Rate limiting, concurrency control, and timeout configuration.
   * Controls global and default throttle behavior for all entities.
   *
   * @default { enabled: false }
   *
   * @example Global rate limiting by IP
   * ```typescript
   * throttle: {
   *   enabled: true,
   *   global: { maxRequests: 1000, windowMs: 60_000, partitionBy: 'ip' },
   *   defaultTimeout: { executeMs: 30_000 },
   * }
   * ```
   *
   * @example With Redis backend and per-tool defaults
   * ```typescript
   * throttle: {
   *   enabled: true,
   *   defaultRateLimit: { maxRequests: 60, windowMs: 60_000, partitionBy: 'session' },
   *   defaultConcurrency: { maxConcurrent: 10 },
   *   defaultTimeout: { executeMs: 30_000 },
   * }
   * ```
   */
  throttle?: GuardConfig;

  /**
   * Health and readiness endpoint configuration.
   * Provides Kubernetes-style `/healthz` (liveness) and `/readyz` (readiness) probes
   * with runtime introspection, dependency health probing, and catalog hashing.
   *
   * **Runtime matrix:**
   * - Node/Bun/Deno/Browser: `/healthz` + `/readyz`
   * - Edge/Cloudflare/Vercel: `/healthz` only
   * - CLI: `/healthz` only
   *
   * @default { enabled: true }
   *
   * @example Default (auto-enabled)
   * ```typescript
   * // health endpoints enabled by default
   * ```
   *
   * @example Custom probes
   * ```typescript
   * health: {
   *   probes: [{
   *     name: 'postgres',
   *     async check() {
   *       await pool.query('SELECT 1');
   *       return { status: 'healthy' };
   *     },
   *   }],
   * }
   * ```
   */
  health?: HealthOptionsInput;

  /**
   * `/metrics` endpoint configuration (issue #397).
   *
   * OFF by default. When `enabled: true`, registers a `GET /metrics`
   * endpoint on the same HTTP listener as `/healthz` that emits Prometheus
   * text exposition (or JSON, via `format: 'json'`) covering:
   *   - process metrics — CPU, RSS, heap, event-loop lag, fd count
   *   - every `@frontmcp/observability` counter (`frontmcp_*_total`)
   *
   * Re-uses the in-memory counter snapshot store from
   * `@frontmcp/observability`, so counters emitted via `createCounter()`
   * are scraped without needing an OTel push pipeline.
   *
   * @example Enable, open to anyone who reaches the listener (`auth` is required)
   * ```typescript
   * metrics: { enabled: true, auth: 'public' }
   * ```
   *
   * @example Token-gated for internet-exposed deployments
   * ```typescript
   * metrics: {
   *   enabled: true,
   *   auth: 'token',
   *   tokenEnv: 'FRONTMCP_METRICS_TOKEN',
   * }
   * ```
   */
  metrics?: MetricsOptionsInput;

  /** MCP Registry domain proof, SEP-2127 server card and AI Catalog. See `McpRegistryOptionsInterface`. */
  registry?: McpRegistryOptionsInput;

  /**
   * Observability configuration — OpenTelemetry tracing, structured logging,
   * and per-request log collection.
   *
   * When set, the SDK auto-loads `@frontmcp/observability` and registers
   * instrumentation hooks for all flows. No explicit plugin import needed.
   *
   * - `true` — enable tracing with defaults
   * - Object — fine-grained control
   *
   * Requires `@frontmcp/observability` to be installed as a dependency.
   *
   * @example
   * ```typescript
   * observability: {
   *   tracing: true,
   *   logging: { sinks: [{ type: 'stdout' }] },
   *   requestLogs: true,
   * }
   * ```
   */
  observability?: ObservabilityOptionsInterface | boolean;

  /**
   * Channels configuration for Claude Code real-time notifications.
   * Enables push-based event channels using the `notifications/claude/channel` extension.
   *
   * When enabled, the server advertises `experimental: { 'claude/channel': {} }` capability.
   * Channels can be declared via `@Channel()` decorator or `channel()` function builder
   * in app definitions.
   *
   * Supported sources: webhook, app-event, agent-completion, job-completion, manual.
   *
   * An `@Event` with the `channel` option is sent to Claude Code sessions without this setting. An explicit
   * `enabled: false` turns that off too.
   *
   * @default { enabled: false }
   *
   * @example Enable channels
   * ```typescript
   * channels: { enabled: true }
   * ```
   *
   * @example With default metadata for all notifications
   * ```typescript
   * channels: {
   *   enabled: true,
   *   defaultMeta: { server: 'my-app', team: 'platform' },
   * }
   * ```
   */
  channels?: ChannelsConfigInput;

  /** MCP Events (SEP-3415): on once an app declares an `@Event`, unless `enabled: false`. */
  events?: EventsConfigOptions;

  /**
   * Authorities configuration for built-in RBAC/ABAC/ReBAC enforcement.
   * Enables the `checkEntryAuthorities` and `filterByAuthorities` flow stages
   * that enforce `authorities` metadata on tools, resources, and prompts.
   *
   * @example Simple role-based setup
   * ```typescript
   * authorities: {
   *   claimsMapping: { roles: 'roles', permissions: 'permissions' },
   *   profiles: {
   *     admin: { roles: { any: ['admin', 'superadmin'] } },
   *   },
   * }
   * ```
   *
   * @example With JWT claims mapping for Keycloak
   * ```typescript
   * authorities: {
   *   claimsMapping: { roles: 'realm_access.roles', permissions: 'scope' },
   *   profiles: {
   *     admin: { roles: { any: ['admin'] } },
   *     matchTenant: {
   *       attributes: {
   *         conditions: [{ path: 'claims.org_id', op: 'eq', value: { fromInput: 'tenantId' } }],
   *       },
   *     },
   *   },
   * }
   * ```
   */
  authorities?: import('@frontmcp/auth').AuthoritiesConfig;

  /**
   * Background tasks configuration per MCP 2025-11-25 tasks spec.
   *
   * Enabled automatically when any tool declares `execution.taskSupport` other
   * than `'forbidden'`. Explicitly set `enabled: false` to disable, or provide
   * custom defaults / a Redis-backed store for multi-node deployments.
   *
   * @example Default (memory, single-node)
   * ```typescript
   * tasks: { enabled: true }
   * ```
   *
   * @example Distributed with Redis
   * ```typescript
   * tasks: {
   *   enabled: true,
   *   redis: { provider: 'redis', host: 'localhost' },
   *   defaultTtlMs: 300_000,
   *   maxTtlMs: 3_600_000,
   * }
   * ```
   */
  tasks?: {
    enabled?: boolean;
    /** `false` keeps tasks in memory although the server has a top-level `redis` or `sqlite`. */
    store?: false;
    redis?: RedisOptionsInput;
    /**
     * Keep tasks in a `@frontmcp/utils` store, such as `{ type: 'cloudflare-d1' }` or
     * `{ type: 'cloudflare-durable-object' }` on Cloudflare Workers. It must be strongly consistent: a status change is a
     * compare-and-set. Wins over `redis` and the top-level `redis` and `sqlite`.
     */
    storage?: StorageConfig;
    keyPrefix?: string;
    /** How long a task is kept that asks for no ttl. One that runs longer is kept, and counted, until it ends. */
    defaultTtlMs?: number;
    /** The longest ttl a task gets, whatever the client asks; a shorter request than 1 second gets 1 second. */
    maxTtlMs?: number;
    defaultPollIntervalMs?: number;
    /**
     * Unfinished tasks a caller may have at once (per session, or per subject under 2026-07-28), whatever their ttl;
     * default 16, at most 1000.
     */
    maxConcurrentPerSession?: number;
    /** `tasks/list` reads `'index'` (the default), or `'scan'` while an instance from before the index still runs. */
    listFrom?: TaskListSource;
    /**
     * Throw at startup instead of warning when the runtime cannot run tasks
     * reliably (edge/serverless). Default: `false`.
     */
    strict?: boolean;
    /** Runner selection — see `TasksConfig.runner`. */
    runner?: 'in-process' | 'cli';
    /**
     * Back the task store with a SQLite database (single-file, local, no Redis
     * needed). Required for cross-invocation persistence in CLI mode.
     */
    sqlite?: {
      path: string;
      encryption?: { secret: string; earlierValues?: 'refuse' | 'rewrite' };
      walMode?: boolean;
      ttlCleanupIntervalMs?: number;
      /** Ms to wait for a lock held by another process before `SQLITE_BUSY`. Default: 5000. */
      busyTimeoutMs?: number;
    };
    /**
     * Command used by the CLI task runner to spawn detached worker processes.
     * When unset, the runner re-invokes the currently-running executable.
     */
    cliRunnerCommand?: {
      exe: string;
      args?: string[];
    };
  };
}

/** A path, or the manifest itself: its fields are checked when a lazy app reads it. */
const serverManifestOptionSchema = z.union(
  [z.string().min(1), z.custom<ServerManifest>((value) => typeof value === 'object' && value !== null)],
  { message: '`manifest` must be the path of a frontmcp.manifest.json, or the manifest itself' },
);

/** The server's `enabled`: a function from an entry to its switch. */
const enabledResolverSchema = z.custom<EnabledResolver>((value) => typeof value === 'function', {
  message: "The server's `enabled` must be a function (entry) => boolean | EnabledSource | undefined",
});

/**
 * 2.0 behaviours to turn on now; see `FrontMcpBaseMetadata.future`. 2.0 has none: the 1.15 flags and `builtInHost`
 * are its behaviour, and a config that still sets one gets a warning naming its entry.
 */
export interface FutureOptions {}

// Loose: a 1.15 flag 2.0 made the behaviour (or a typo) is kept, so the server can name its entry in one warning
// (`warnIfUnknownFutureFlags`) instead of failing validation.
const futureOptionsSchema = z.looseObject({});

const frontMcpBaseShape = {
  info: serverInfoOptionsSchema,
  // Captured call-site dir (#469 — anchors auth.ui relative paths). Passthrough
  // so it survives the strict-object parse and reaches the scope metadata.
  __sourceDir: z.string().optional(),
  instructions: z.string().optional(),
  instructionsBudget: instructionsBudgetOptionsSchema.optional(),
  manifest: serverManifestOptionSchema.optional(),
  enabled: enabledResolverSchema.optional(),
  providers: z.array(annotatedFrontMcpProvidersSchema).optional().default([]),
  authProvidersVault: authProvidersVaultOptionsSchema.optional(),
  lifecycle: lifecycleOptionsSchema.optional(),
  future: futureOptionsSchema.optional(),
  container: containerOptionSchema.optional(),
  offload: offloadOptionsSchema.optional(),
  devtools: devtoolsOptionsSchema.optional(),
  tools: z.array(annotatedFrontMcpToolsSchema).optional().default([]),
  resources: z.array(annotatedFrontMcpResourcesSchema).optional().default([]),
  skills: z.array(annotatedFrontMcpSkillsSchema).optional().default([]),
  plugins: z.array(annotatedFrontMcpPluginsSchema).optional().default([]),
  adapters: z.array(annotatedFrontMcpAdaptersSchema).optional().default([]),
  flows: z.array(annotatedFrontMcpFlowsSchema).optional(),
  apps: z.array(annotatedFrontMcpAppSchema),
  serve: z.boolean().optional().default(true),
  http: httpOptionsSchema.optional(),
  redis: redisOptionsSchema.optional(),
  pubsub: pubsubOptionsSchema.optional(),
  transport: transportOptionsSchema.optional().transform((val) => val ?? transportOptionsSchema.parse({})),
  session: z
    .never({
      error: 'session is removed (BC2-053): use transport.protocol and transport.platformDetection',
    })
    .optional(),
  logging: loggingOptionsSchema.optional(),
  pagination: paginationOptionsSchema.optional(),
  fetch: outboundFetchOptionsSchema.optional(),
  storage: z.object({ memory: z.enum(['warn', 'acknowledged', 'error']).optional() }).optional(),
  elicitation: elicitationOptionsSchema.optional(),
  skillsConfig: skillsConfigOptionsSchema.optional(),
  extApps: extAppsOptionsSchema.optional(),
  sqlite: sqliteOptionsSchema.optional(),
  ui: z
    .object({
      cdnOverrides: z.record(z.string(), z.string()).optional(),
      escapeStringResults: z.boolean().optional(),
      servingMode: widgetServingModeSchema.optional(),
    })
    .optional(),
  /**
   * Output-validation policy applied after entry-level Zod parsing succeeds.
   * `allowNonFinite: true` lets `Infinity`, `-Infinity`, and `NaN` reach JSON
   * serialization (where they become `null`). Default is `false` — non-finite
   * numeric output throws `InvalidOutputError`.
   */
  output: outputPolicySchema.optional(),
  input: inputPolicySchema.optional(),
  clients: clientProfilesOptionsSchema.optional(),
  idempotency: idempotencyOptionsSchema.optional(),
  files: filesOptionsSchema.optional(),
  jobs: z
    .object({
      enabled: z.boolean(),
      // Opt-in for `register_workflow` (GHSA-58v2-gpcc-jmqv).
      // Omitting it here would let Zod strip the flag before the scope reads
      // it, leaving the documented escape hatch permanently off.
      allowDynamicRegistration: z.boolean().optional(),
      store: sharedStoreOrMemorySchema('jobs.store', 'runs').optional(),
      defaultTimeoutMs: z
        .number()
        .int()
        .nonnegative()
        .max(MAX_JOB_TIMER_MS, timerLimitMessage('jobs.defaultTimeoutMs'))
        .optional(),
      defaultWorkflowTimeoutMs: z
        .number()
        .int()
        .nonnegative()
        .max(MAX_JOB_TIMER_MS, timerLimitMessage('jobs.defaultWorkflowTimeoutMs'))
        .optional(),
      runner: z
        .enum(['inline', 'worker', 'detached'], { message: "jobs.runner must be 'inline', 'worker' or 'detached'" })
        .optional(),
      detached: z
        .object({
          boot: z.enum(['server', 'app'], { message: "jobs.detached.boot must be 'server' or 'app'" }).optional(),
          maxRuns: z.number().int().positive().optional(),
          maxRunsPerCaller: z.number().int().positive().optional(),
        })
        .strict()
        .optional(),
      background: z.object({ maxRunsPerCaller: z.number().int().positive().optional() }).strict().optional(),
      admission: z
        .object({
          concurrency: z.number().int().positive().optional(),
          memoryMb: z.number().positive().optional(),
          maxWaitMs: z.number().int().nonnegative().optional(),
          scope: z
            .enum(['process', 'machine'], { message: "jobs.admission.scope must be 'process' or 'machine'" })
            .optional(),
        })
        .optional(),
    })
    .optional(),
  loader: packageLoaderSchema.optional(),
  throttle: guardConfigSchema.optional(),
  observability: observabilityOptionsSchema,
  health: healthOptionsSchema.optional(),
  metrics: metricsOptionsSchema.optional(),
  registry: mcpRegistryOptionsSchema.optional(),
  channels: channelsConfigSchema.optional(),
  events: eventsConfigSchema.optional(),
  authorities: z
    .object({
      claimsMapping: z.record(z.string(), z.string().optional()).optional(),
      profiles: z.record(z.string(), z.looseObject({})).optional(),
      relationshipResolver: z.any().optional(),
      evaluators: z.record(z.string(), z.any()).optional(),
      claimsResolver: z.any().optional(),
      scopeMapping: z
        .object({
          roles: z.record(z.string(), z.array(z.string())).optional(),
          permissions: z.record(z.string(), z.array(z.string())).optional(),
          profiles: z.record(z.string(), z.array(z.string())).optional(),
        })
        .optional(),
      pipes: z.array(z.any()).optional(),
    })
    .optional(),
  tasks: z
    .object({
      enabled: z.boolean().optional(),
      store: z.literal(false, { error: 'tasks.store must be false (tasks kept in memory)' }).optional(),
      redis: redisOptionsSchema.optional(),
      storage: z
        .custom<StorageConfig>((value) => typeof value === 'object' && value !== null && !Array.isArray(value), {
          message: "tasks.storage must be a storage config, such as { type: 'cloudflare-d1' }",
        })
        .optional(),
      keyPrefix: z.string().optional(),
      defaultTtlMs: z.number().int().positive().optional(),
      maxTtlMs: z.number().int().positive().optional(),
      defaultPollIntervalMs: z.number().int().positive().optional(),
      maxConcurrentPerSession: z.number().int().positive().max(MAX_CONCURRENT_TASKS_PER_SESSION).optional(),
      listFrom: z.enum(['scan', 'index']).optional(),
      strict: z.boolean().optional(),
      runner: z.enum(['in-process', 'cli']).optional(),
      sqlite: z
        .object({
          path: z.string().min(1),
          encryption: z
            .object({ secret: z.string().min(1), earlierValues: z.enum(['refuse', 'rewrite']).optional() })
            .optional(),
          walMode: z.boolean().optional(),
          ttlCleanupIntervalMs: z.number().int().positive().optional(),
          busyTimeoutMs: z.number().int().nonnegative().optional(),
        })
        .optional(),
      cliRunnerCommand: z
        .object({
          exe: z.string().min(1),
          args: z.array(z.string()).optional(),
        })
        .optional(),
    })
    .refine((tasks) => !(tasks.store === false && (tasks.redis || tasks.sqlite || tasks.storage)), {
      message: 'tasks.store: false keeps tasks in memory, so it takes no tasks.redis, tasks.sqlite or tasks.storage',
    })
    .optional(),
} satisfies RawZodShape<FrontMcpBaseMetadata>;

export const frontMcpBaseSchema = z.object(frontMcpBaseShape);

export interface FrontMcpMultiAppMetadata extends FrontMcpBaseMetadata {
  splitByApp?: false;
  auth?: AuthOptionsInput;
}

const frontMcpMultiAppShape = {
  splitByApp: z.literal(false).default(false).describe('If true, each app gets its own scope & basePath.'),
  auth: authOptionsSchema.optional().describe("Configures the server's default authentication provider."),
} satisfies RawZodShape<FrontMcpMultiAppMetadata, FrontMcpBaseMetadata>;

const frontMcpMultiAppSchema = frontMcpBaseSchema.extend(frontMcpMultiAppShape);

export interface FrontMcpSplitByAppMetadata extends FrontMcpBaseMetadata {
  splitByApp: true;
  auth?: AuthOptionsInput;
}

const frontMcpSplitByAppShape = {
  splitByApp: z.literal(true).describe('If false, apps are grouped under the same scope & basePath.'),
  auth: authOptionsSchema.optional().describe("Configures the server's default authentication provider."),
} satisfies RawZodShape<FrontMcpSplitByAppMetadata, FrontMcpBaseMetadata>;

const frontMcpSplitByAppSchema = frontMcpBaseSchema.extend(frontMcpSplitByAppShape);

export type FrontMcpMetadata = FrontMcpMultiAppMetadata | FrontMcpSplitByAppMetadata;

/** `T` with each `pagination` field optional, as the config schema fills them in. */
type WithPaginationInput<T> = Omit<T, 'pagination'> & { pagination?: PaginationOptionsInput };

/**
 * The config `@FrontMcp()` takes: {@link FrontMcpMetadata} with each `pagination` field optional, since the config
 * is parsed and its defaults filled in before the server reads it as `FrontMcpMetadata`.
 */
export type FrontMcpMetadataInput =
  WithPaginationInput<FrontMcpMultiAppMetadata> | WithPaginationInput<FrontMcpSplitByAppMetadata>;

/**
 * Type guard for persistence object shape (simplified - no enabled flag)
 */
function isPersistenceObject(
  value: unknown,
): value is { redis?: unknown; defaultTtlMs?: number } | false | undefined | null {
  if (value === undefined || value === null) return true;
  if (value === false) return true; // Explicitly disabled
  if (typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  // Check optional properties have correct types if present
  if ('defaultTtlMs' in obj && typeof obj['defaultTtlMs'] !== 'number') return false;
  return true;
}

/**
 * Transform function to auto-populate transport.persistence from global redis config.
 * This enables automatic transport session persistence when global redis is configured.
 *
 * New simplified behavior:
 * - `persistence: false` → explicitly disabled
 * - `persistence: { redis?: ... }` → enabled with config
 * - `persistence: undefined` → auto-enable when global redis exists
 *
 * Behavior:
 * - If redis is set AND transport.persistence is not configured → auto-enable with global redis
 * - If transport.persistence is false → respect explicit disable
 * - If transport.persistence.redis is explicitly set → use that config
 * - If transport.persistence is object without redis → use global redis
 */
function applyAutoTransportPersistence<T extends { redis?: unknown; transport?: { persistence?: unknown } }>(
  data: T,
): T {
  // If no global redis config, nothing to auto-enable
  if (!data.redis) return data;

  // Safe access with type guard validation
  const transport = data.transport as { persistence?: unknown } | undefined;
  const rawPersistence = transport?.persistence;

  // Validate persistence shape at runtime (should always pass after Zod validation)
  if (!isPersistenceObject(rawPersistence)) {
    return data; // Invalid shape, don't modify
  }

  // Case 1: persistence explicitly disabled (false) - respect that
  if (rawPersistence === false) {
    return data;
  }

  // Case 2: persistence is an object with explicit redis config - use that
  if (rawPersistence && typeof rawPersistence === 'object' && 'redis' in rawPersistence && rawPersistence.redis) {
    return data;
  }

  // Case 3: persistence is an object without redis - use global redis
  if (rawPersistence && typeof rawPersistence === 'object') {
    return {
      ...data,
      transport: {
        ...transport,
        persistence: {
          ...rawPersistence,
          redis: data.redis,
        },
      },
    };
  }

  // Case 4: persistence not configured at all - auto-enable with global redis
  if (rawPersistence === undefined) {
    return {
      ...data,
      transport: {
        ...transport,
        persistence: {
          redis: data.redis,
        },
      },
    };
  }

  return data;
}

export const frontMcpMetadataSchema = frontMcpMultiAppSchema
  .or(frontMcpSplitByAppSchema)
  .transform(applyAutoTransportPersistence);

parseShapes.config = {
  base: frontMcpBaseShape,
  multiApp: frontMcpMultiAppShape,
  splitByApp: frontMcpSplitByAppShape,
  transform: applyAutoTransportPersistence,
};

/** The server's schema checks the value of `key`, which CLI mode keeps as given: the server's defaults would change it. */
function checkedAsServer(key: keyof typeof frontMcpBaseShape) {
  return z
    .unknown()
    .superRefine((value, ctx) => {
      if (value === undefined) return;
      const issues = frontMcpBaseShape[key].safeParse(value).error?.issues ?? [];
      for (const issue of issues) ctx.addIssue({ ...issue });
    })
    .optional();
}

/** Keys the server validates and CLI mode leaves off: checked, then left out of its config. */
const CLI_OFF_KEYS = ['session', 'clients', 'observability', 'registry', 'channels'] as const;

/**
 * Lite config parser for CLI mode.
 * Fully parses only the fields needed for tool/resource execution; the others are checked with the server's schemas
 * and kept as given, so CLI mode runs without the server's defaults for transport, HTTP, elicitation and the rest.
 */
const frontMcpLiteSchema = z.object({
  info: serverInfoOptionsSchema,
  // Captured call-site dir (#469) — round-trip through the lite parser too.
  __sourceDir: z.string().optional(),
  // Server-level instructions injected into the MCP `initialize` response.
  // Must round-trip through the lite parser so CLI/MCPB builds preserve it.
  instructions: z.string().optional(),
  instructionsBudget: instructionsBudgetOptionsSchema.optional(),
  manifest: serverManifestOptionSchema.optional(),
  enabled: enabledResolverSchema.optional(),
  providers: z.array(annotatedFrontMcpProvidersSchema).optional().default([]),
  authProvidersVault: authProvidersVaultOptionsSchema.optional(),
  lifecycle: lifecycleOptionsSchema.optional(),
  future: futureOptionsSchema.optional(),
  container: containerOptionSchema.optional(),
  offload: offloadOptionsSchema.optional(),
  devtools: devtoolsOptionsSchema.optional(),
  tools: z.array(annotatedFrontMcpToolsSchema).optional().default([]),
  resources: z.array(annotatedFrontMcpResourcesSchema).optional().default([]),
  skills: z.array(annotatedFrontMcpSkillsSchema).optional().default([]),
  plugins: z.array(annotatedFrontMcpPluginsSchema).optional().default([]),
  adapters: z.array(annotatedFrontMcpAdaptersSchema).optional().default([]),
  flows: z.array(annotatedFrontMcpFlowsSchema).optional(),
  apps: z.array(annotatedFrontMcpAppSchema),
  serve: z.boolean().optional().default(false),
  splitByApp: z.boolean().optional().default(false),
  auth: authOptionsSchema.optional(),
  logging: loggingOptionsSchema.optional(),
  skillsConfig: skillsConfigOptionsSchema.optional(),
  loader: packageLoaderSchema.optional(),
  http: checkedAsServer('http'),
  pubsub: checkedAsServer('pubsub'),
  transport: checkedAsServer('transport').transform((val) => val ?? transportOptionsSchema.parse({})),
  pagination: checkedAsServer('pagination'),
  fetch: checkedAsServer('fetch'),
  elicitation: checkedAsServer('elicitation'),
  extApps: checkedAsServer('extApps'),
  ui: checkedAsServer('ui'),
  // The CLI host picks the stores and runners of its tasks and jobs from these
  redis: frontMcpBaseShape.redis,
  sqlite: frontMcpBaseShape.sqlite,
  jobs: frontMcpBaseShape.jobs,
  idempotency: frontMcpBaseShape.idempotency,
  files: frontMcpBaseShape.files,
  tasks: frontMcpBaseShape.tasks,
  events: frontMcpBaseShape.events,
  throttle: checkedAsServer('throttle'),
  health: checkedAsServer('health'),
  metrics: checkedAsServer('metrics'),
  // Kept as given, as the scope's authorities engine reads it (#366): the server's schema drops keys it doesn't know
  authorities: checkedAsServer('authorities'),
  // Output-validation policy (see `frontMcpBaseSchema.output`). CLI mode
  // honors the same `allowNonFinite` switch as the full server.
  output: outputPolicySchema.optional(),
  input: inputPolicySchema.optional(),
  session: checkedAsServer('session'),
  clients: checkedAsServer('clients'),
  observability: checkedAsServer('observability'),
  registry: checkedAsServer('registry'),
  channels: checkedAsServer('channels'),
});

/**
 * Parse config for CLI mode: an invalid value fails as on the server, and a valid one is kept without the server's
 * defaults or its transport auto-persistence.
 */
export function parseFrontMcpConfigLite(input: FrontMcpConfigInput | FrontMcpConfigType): FrontMcpConfigType {
  const config: Record<string, unknown> = frontMcpLiteSchema.parse(input);
  for (const key of CLI_OFF_KEYS) delete config[key];
  return config as unknown as FrontMcpConfigType;
}

export type FrontMcpMultiAppConfig = z.infer<typeof frontMcpMultiAppSchema>;
export type FrontMcpSplitByAppConfig = z.infer<typeof frontMcpSplitByAppSchema>;

/** Output type after zod parsing (with defaults applied) */
export type FrontMcpConfigType = z.infer<typeof frontMcpMetadataSchema>;

/** Input type for FrontMCP configuration (before zod defaults) */
export type FrontMcpConfigInput = z.input<typeof frontMcpMetadataSchema>;

export interface AppScopeMetadata extends Omit<FrontMcpSplitByAppMetadata, 'splitByApp'> {
  id: string;
  apps: [AppType];
  auth?: AuthOptions;
}

export interface MultiAppScopeMetadata extends FrontMcpMultiAppMetadata {
  id: string;
  apps: AppType[];
}

export type ScopeMetadata = AppScopeMetadata | MultiAppScopeMetadata;

// The redis option's `client` is typed `RedisClientInput`. This file's emitted declarations name that
// type, and tsc names it by this re-export; without one it writes a path into the repository's utils
// build (`libs/utils/dist/...`), which a consumer of the published package cannot resolve (#1503).
export type { RedisClientInput } from '@frontmcp/utils';
