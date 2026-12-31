import type { AuthProvidersVaultOptions } from '@frontmcp/auth';
import { authProvidersVaultOptionsSchema } from '@frontmcp/auth/schemas';
import { guardConfigSchema, type GuardConfig } from '@frontmcp/guard';
import { internalZ as z } from '@frontmcp/lazy-zod';

import type { ServerManifest } from '../../manifest/server-manifest.schema';
import { containerHandleOf } from '../../provider/container-handle';
import type { FrontMcpContainer } from '../../provider/create-container';
import { MAX_CONCURRENT_TASKS_PER_SESSION, type TaskListSource } from '../../task/task.types';
import type { AdapterType, AppType, PluginType, ProviderType, ResourceType, SkillType, ToolType } from '../interfaces';
import {
  annotatedFrontMcpAdaptersSchema,
  annotatedFrontMcpAppSchema,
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
  type SessionOptionsInterface,
  type SkillsConfigOptionsInput,
  type SqliteOptionsInput,
  type TransportOptionsInput,
} from '../types';
import { legacySessionOptionsSchema } from '../types/options/session/schema';
import { packageLoaderSchema, type PackageLoader } from './app.metadata';
import { channelsConfigSchema, type ChannelsConfigInput } from './channel.metadata';
import { type EnabledResolver } from './enabled.metadata';
import { eventsConfigSchema, type EventsConfigOptions } from './event.metadata';
import { inputPolicySchema, type InputPolicy } from './input-policy';
import { MAX_JOB_TIMER_MS, timerLimitMessage } from './job.metadata';
import { outputPolicySchema, type OutputPolicy } from './output-policy';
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
   * `skill://index.json` resource and `skill://{skillPath}/SKILL.md`
   * resources, or the `skills/search` and `skills/load` MCP extension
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
   * Supports both Redis and Vercel KV providers.
   */
  redis?: RedisOptionsInput;

  /**
   * Pub/Sub configuration (Redis-only)
   * Required for resource subscriptions when using Vercel KV for sessions.
   * Falls back to `redis` config if not specified and redis is configured with Redis provider.
   */
  pubsub?: PubsubOptionsInput;

  /**
   * Transport and session lifecycle configuration
   * Controls transport protocols, session management, and persistence
   * @default {} (all transport options use their schema defaults)
   */
  transport?: TransportOptionsInput; // Optional in input, but always defined in output

  /**
   * The pre-1.0 session options, replaced by `transport` in v1.0.
   *
   * @deprecated Ignored: sessions follow `transport.protocol` (`'stateless-api'` serves without
   * them) and platform detection is `transport.platformDetection`. Accepted only so a config that
   * still sets it gets a startup warning instead of losing it silently. Removed in the next major.
   */
  session?: SessionOptionsInterface;

  /**
   * Additional providers that are available to all apps.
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

  /** 2.0 behaviours to turn on now. Each 1.x warning about one names its flag here. */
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
     * `'auto'`, which renders the widget into every `tools/call` result (`_meta['ui/html']`), except
     * for OpenAI Apps SDK clients, which render it from its `ui://` resource.
     *
     * @example MCP Apps hosts and ChatGPT load widgets from `ui://` — skip the per-call page
     * ```typescript
     * ui: { servingMode: 'static' }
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
     * Allow `register_workflow` to register a workflow of declared jobs at runtime. `register_job` refuses every
     * script. Off by default, see JobsConfig.
     *
     * @default false
     */
    allowDynamicRegistration?: boolean;
    /**
     * How many workflows one caller keeps registered at runtime; anonymous callers share one count.
     *
     * @default 1000
     */
    maxRuntimeWorkflowsPerCaller?: number;
    /**
     * Where runs and dynamic definitions are kept: Redis, or a SQLite file the processes on one machine
     * share (`@frontmcp/storage-sqlite`). Without one, the top-level `redis` (unless Vercel KV), then
     * the top-level `sqlite`, then memory. `false` keeps them in memory although the server has a top-level
     * `redis` or `sqlite`.
     */
    store?:
      | false
      | {
          redis?: RedisOptionsInput;
          sqlite?: SqliteOptionsInput & { path: string };
          keyPrefix?: string;
        };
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
     * When job attempts (and workflow steps) may start: at most `concurrency` at once, each claiming `memoryMb` of
     * free memory. An attempt waits up to `maxWaitMs` (default 600000) and is then refused with
     * `JOB_ADMISSION_TIMEOUT`. `scope: 'process'` (the default) counts this process's attempts; `'machine'` those of
     * every process on the machine that shares the job store, its detached runners included, which hold leases in it.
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
   * @example Enable with defaults
   * ```typescript
   * metrics: { enabled: true }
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
    keyPrefix?: string;
    defaultTtlMs?: number;
    /** The longest ttl a task gets, whatever the client asks; a shorter request than 1 second gets 1 second. */
    maxTtlMs?: number;
    defaultPollIntervalMs?: number;
    /** Unfinished tasks a caller may have at once (per session, or per subject under 2026-07-28); default 16, at most 1000. */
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
      encryption?: { secret: string };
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

/** Why `jobs.store` was refused: the field of its object that is wrong, or the values it takes. */
function jobsStoreError(issue: { code?: string; errors?: Array<Array<{ path: PropertyKey[]; message: string }>> }) {
  if (issue.code !== 'invalid_union') return undefined;
  const nested = issue.errors?.flat().find((error) => error.path.length > 0);
  if (nested) return `jobs.store.${nested.path.map(String).join('.')}: ${nested.message}`;
  return 'jobs.store must be false (runs kept in memory) or an object with redis or sqlite';
}

/** 2.0 behaviours to turn on now; see `FrontMcpBaseMetadata.future`. */
export interface FutureOptions {
  /**
   * The 2.0 HTTP host (#1582). The built-in node:http host serves every request, with no fallback to Express:
   * installing `@frontmcp/host-express` is the opt-in to Express. A JSON body in a charset other than UTF-8 gets
   * 415, a gzip, deflate or br body is decoded with the body limit on its decoded size, a form body is parsed as flat
   * fields, `getHandler()` returns a Node request listener, and an Express-only request or response member
   * (`res.sendFile()`, `req.ip`, ...) throws, naming the member.
   * @default false
   */
  builtInHost?: boolean;
  /**
   * The 2.0 token claims (#1574). FrontMCP alone sets the claims it reads to tell a person from a machine (`gty`,
   * `idtyp`, `client_id`, `azp`, `cid`, `appid`): a local `auth.authenticate()` verifier's `claims` lose them before
   * the token is issued, so a person's token never reads as a machine's. FrontMCP's own `client_credentials` tokens
   * keep their `gty` and `client:<id>` subject.
   * @default false
   */
  reservedClaims?: boolean;
  /**
   * The 2.0 hook answers on `tools:call-tool`. A hook's `ctx.respond(value)` before the call has an output (the tool
   * did not run, or did not return) answers with `value` as the tool's output, as `ctx.state.toolContext.respond()`
   * does: it is checked against `outputSchema` and sent as `content` and `structuredContent`, and a `CallToolResult`
   * with a `content` array is sent as it is. Off, the value is sent as a whole result, so a bare output value reaches
   * the client with an empty `content`, and a warning names the tool once.
   * @default false
   */
  finalizeHookAnswers?: boolean;
  /**
   * The 2.0 flow names. `scope.registryFlows()` refuses a flow class whose name another class already registered,
   * a built-in flow such as `tools:list-tools` included, with `FlowNameConflictError`. Off, the new class replaces
   * the registered flow, and a warning names the flow once. Registering the same class again is allowed either way.
   * @default false
   */
  uniqueFlowNames?: boolean;
  /**
   * The 2.0 closing stages of a streamed request. Under MCP 2026-07-28, a request answered with an SSE stream (a tool
   * call that reports progress or logs, `subscriptions/listen`) runs the closing stages of `http:request` (`audit`,
   * `metrics`, `releaseSemaphore`, `releaseQuota`, `finalize`) and their hooks once the stream ends, so after the
   * tool's work. Off, they run before the stream starts, so before the tool runs, and a warning names the option
   * once when a hook joins them.
   * @default false
   */
  finalizeAfterStream?: boolean;
  /**
   * The 2.0 `availableWhen` check. An entry whose `availableWhen` lists a value FrontMCP never reports for its axis
   * (`runtime: ["nodejs"]`, `os: ["macos"]`; `env` is not checked) fails startup with `EntryValidationError`. Off,
   * such an entry is never available, as in 1.x, and a warning names it once.
   * @default false
   */
  strictAvailableWhen?: boolean;
  /**
   * The 2.0 entry names. Two tools, or two prompts, of one app (or of the server) declared under the same name and
   * both available fail startup with `EntryValidationError`. Off, only the first is listed and called, as in 1.x,
   * and a warning names them once. Versions of an entry whose `availableWhen` keeps them apart are allowed either way.
   * @default false
   */
  uniqueEntryNames?: boolean;
  /**
   * The 2.0 check of `throttle.storage`. A storage config with keys the storage factory does not read
   * (`{ provider: 'redis', host }`) stops the server at startup, instead of a warning and a storage built from the
   * keys it reads, which with none of them is auto-detected: per-instance memory without `REDIS_URL`.
   * @default false
   */
  strictThrottleStorage?: boolean;
  /**
   * The 2.0 request Host checks. A local or remote server whose issuer nothing pins (no `FRONTMCP_PUBLIC_URL`,
   * `FRONTMCP_PUBLIC_HOST`, `auth.local.issuer` or allowed hosts) takes a client assertion (`private_key_jwt`) only for
   * an address `auth.expectedAudience` lists, or for a loopback address. A server with a configured address but no
   * `auth.local.issuer` refuses a token whose `frontmcp_server` names another server; one that names no server is still
   * accepted. In transparent mode, allowed hosts that name
   * several hosts no longer set the token audience: set `auth.expectedAudience`. Off, each of these is accepted as in
   * 1.x, and a warning says so at startup.
   * @default false
   */
  strictRequestHost?: boolean;
  /**
   * The 2.0 pages of `servingMode: 'direct-url'` widgets. The server's route sends a `sandbox` policy, so a widget page
   * has an origin of its own instead of the server's: its scripts run, but it has no cookies and no storage, and its
   * requests to the server are cross-origin. Off, the page runs on the server's origin, and a warning says so at startup
   * on a server that signs people in.
   * @default false
   */
  sandboxedWidgetPages?: boolean;
  /**
   * The 2.0 store keys. What the server keeps in a Redis, SQLite or KV store names it by its `info.name`: tool
   * approvals, the credentials of `authProvidersVault` and `this.credentials`, the secrets of `this.secureStore`,
   * remembered consent, registered clients, sessions, waiting elicitations, and the tasks of a signed-in caller without
   * a session. Servers that share a store then find only their own. A prefix that you set stays as it is. What was
   * stored before is not found any more, except registered clients: people connect again, and consent and approvals are
   * asked again. Turn it on for all instances of a server at once. Off, servers of one store share these. While it is
   * not set, a warning says so at startup; for that the server keeps its name in the store under `store-server`.
   * @default false
   */
  storesPerServer?: boolean;
  /**
   * The 2.0 return address of a sign-in provider (`auth.provider`, `auth.providers`): `local.issuer`, else
   * `FRONTMCP_PUBLIC_URL`, else the address that `FRONTMCP_PUBLIC_HOST` names, without the entry path, followed by
   * `/oauth/provider/<id>/callback`. Allow it at the provider before you turn this on. Off, `FRONTMCP_PUBLIC_URL` does
   * not count and the entry path is in the address, as in 1.x, and a warning names both addresses where they differ.
   * @default false
   */
  publicReturnAddress?: boolean;
  /**
   * The 2.0 end of a sign-in in local and remote mode. A refresh token lasts no longer than 90 days after the user
   * signed in, however often it was refreshed: a refresh after that answers 400 `invalid_grant`, and the client starts
   * a sign-in. A refresh token stored before 1.15.14 counts from when it was issued. Off, each refresh gives another 30
   * days, and in remote mode a warning says so.
   * @default false
   */
  limitGrantAge?: boolean;
  /**
   * The 2.0 name of a user in a rule, for a server that accepts users of several issuers. For a user whom another
   * issuer than the server's own named, `user.sub` in `authorities`, the `userSub` of a `relationshipResolver` and what
   * `audience.sub` of an event is compared with are `issuer-principal:<encoded issuer>:<subject>`, as
   * `qualifiedSubject(subject, { issuer })` of `@frontmcp/auth` builds it. Off, they are the subject alone, whichever
   * issuer named it, and a warning says so at startup. A rule can read `user.subject` and `user.principalIssuer` with
   * or without it.
   * @default false
   */
  qualifiedSubjects?: boolean;
  /**
   * The 2.0 hooks of providers. The hooks of a provider are those of the class it names, in `useClass` or else in
   * `provide`, and they run for a CONTEXT-scoped provider with `useFactory` or `useValue` and for the own `providers` of
   * an `@Agent` too. A provider whose value, factory or static `with()` gives no instance with those hooks stops the
   * server at startup, or fails the call where the instance is built for each request. Off, such hooks are left out as
   * in 1.x, and a warning names them.
   * @default false
   */
  strictProviderHooks?: boolean;
  /**
   * The 2.0 limits of tasks. With `tasks.runner: 'cli'`, the server takes the place of each task's run in the rate and
   * concurrency limits (the tool's own and those of `throttle`) before it starts the worker process, and gives the
   * concurrency slot back once the worker ended. A run that a limit refuses ends its task with the error of a call. Off,
   * such tasks are not counted, as in 1.x, and a warning names the tools once.
   * @default false
   */
  strictTaskLimits?: boolean;
  /**
   * The 2.0 keys of stored events. An app with an endpoint of its own (`splitByApp`, a standalone app) keeps its event
   * subscriptions, deliveries and cursors under `<keyPrefix>app:<hash of its id>:`. Off, all apps of the server keep
   * them under the one prefix of `events.store`, as in 1.x, and a warning names each such app that stores them in Redis
   * or SQLite. The subscriptions stored before the change are not found after it, and their clients subscribe again.
   * @default false
   */
  eventKeysByApp?: boolean;
  /**
   * The 2.0 owner of an entry registered at runtime (`jobs.allowDynamicRegistration`). `list_workflows` shows it, and
   * `execute_workflow` runs it, only for the caller who registered it: a subject with its issuer and tenant, or the
   * session of an anonymous caller. Another caller needs `execute` rules the entry declares. Off, every caller is
   * listed it and runs it, as in 1.x, and a warning says so at startup.
   * @default false
   */
  privateRuntimeEntries?: boolean;
  /**
   * The 2.0 store of used client assertions. With `auth.clientCredentials` and a `private_key_jwt` client, the server
   * does not start when it would record used assertions once per instance: a serverless or distributed deployment
   * without a persistent `auth.tokenStorage`, or a storage without a conditional write (Cloudflare KV). Off, it starts,
   * and a warning says so: at startup, or for such a storage when the first assertion comes.
   * @default false
   */
  strictClientAssertionStorage?: boolean;
}

const futureOptionsSchema = z.object({
  builtInHost: z.boolean().optional(),
  reservedClaims: z.boolean().optional(),
  finalizeHookAnswers: z.boolean().optional(),
  uniqueFlowNames: z.boolean().optional(),
  finalizeAfterStream: z.boolean().optional(),
  strictAvailableWhen: z.boolean().optional(),
  uniqueEntryNames: z.boolean().optional(),
  strictThrottleStorage: z.boolean().optional(),
  strictRequestHost: z.boolean().optional(),
  sandboxedWidgetPages: z.boolean().optional(),
  storesPerServer: z.boolean().optional(),
  publicReturnAddress: z.boolean().optional(),
  limitGrantAge: z.boolean().optional(),
  qualifiedSubjects: z.boolean().optional(),
  strictProviderHooks: z.boolean().optional(),
  strictTaskLimits: z.boolean().optional(),
  eventKeysByApp: z.boolean().optional(),
  privateRuntimeEntries: z.boolean().optional(),
  strictClientAssertionStorage: z.boolean().optional(),
});

export const frontMcpBaseSchema = z.object({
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
  apps: z.array(annotatedFrontMcpAppSchema),
  serve: z.boolean().optional().default(true),
  http: httpOptionsSchema.optional(),
  redis: redisOptionsSchema.optional(),
  pubsub: pubsubOptionsSchema.optional(),
  transport: transportOptionsSchema.optional().transform((val) => val ?? transportOptionsSchema.parse({})),
  // Deprecated and ignored (#702): kept so `warnIfSessionModeIgnored` can warn about it at startup
  session: legacySessionOptionsSchema.optional(),
  logging: loggingOptionsSchema.optional(),
  pagination: paginationOptionsSchema.optional(),
  fetch: outboundFetchOptionsSchema.optional(),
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
  jobs: z
    .object({
      enabled: z.boolean(),
      // Opt-in for `register_job` / `register_workflow` (GHSA-58v2-gpcc-jmqv).
      // Omitting it here would let Zod strip the flag before the scope reads
      // it, leaving the documented escape hatch permanently off.
      allowDynamicRegistration: z.boolean().optional(),
      maxRuntimeWorkflowsPerCaller: z.number().int().positive().optional(),
      store: z
        .union(
          [
            z.literal(false),
            z
              .object({
                redis: redisOptionsSchema.optional(),
                sqlite: sqliteOptionsSchema.extend({ path: z.string().min(1) }).optional(),
                keyPrefix: z.string().optional(),
              })
              .loose()
              .refine((store) => !(store.redis && store.sqlite), {
                message: 'jobs.store takes redis or sqlite, not both',
              }),
          ],
          { error: jobsStoreError },
        )
        .optional(),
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
          encryption: z.object({ secret: z.string().min(1) }).optional(),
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
    .refine((tasks) => !(tasks.store === false && (tasks.redis || tasks.sqlite)), {
      message: 'tasks.store: false keeps tasks in memory, so it takes no tasks.redis or tasks.sqlite',
    })
    .optional(),
} satisfies RawZodShape<FrontMcpBaseMetadata>);

export interface FrontMcpMultiAppMetadata extends FrontMcpBaseMetadata {
  splitByApp?: false;
  auth?: AuthOptionsInput;
}

const frontMcpMultiAppSchema = frontMcpBaseSchema.extend({
  splitByApp: z.literal(false).default(false).describe('If true, each app gets its own scope & basePath.'),
  auth: authOptionsSchema.optional().describe("Configures the server's default authentication provider."),
} satisfies RawZodShape<FrontMcpMultiAppMetadata, FrontMcpBaseMetadata>);

export interface FrontMcpSplitByAppMetadata extends FrontMcpBaseMetadata {
  splitByApp: true;
  auth?: AuthOptionsInput;
}

const frontMcpSplitByAppSchema = frontMcpBaseSchema.extend({
  splitByApp: z.literal(true).describe('If false, apps are grouped under the same scope & basePath.'),
  auth: authOptionsSchema.optional().describe("Configures the server's default authentication provider."),
} satisfies RawZodShape<FrontMcpSplitByAppMetadata, FrontMcpBaseMetadata>);

export type FrontMcpMetadata = FrontMcpMultiAppMetadata | FrontMcpSplitByAppMetadata;

/** `T` with each `pagination` field optional, as the config schema fills them in. */
type WithPaginationInput<T> = Omit<T, 'pagination'> & { pagination?: PaginationOptionsInput };

/**
 * The config `@FrontMcp()` takes: {@link FrontMcpMetadata} with each `pagination` field optional, since the config
 * is parsed and its defaults filled in before the server reads it as `FrontMcpMetadata`.
 */
export type FrontMcpMetadataInput =
  | WithPaginationInput<FrontMcpMultiAppMetadata>
  | WithPaginationInput<FrontMcpSplitByAppMetadata>;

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

/** The server's schema checks the value of `key`, which CLI mode keeps as given: the server's defaults would change it. */
function checkedAsServer(key: keyof typeof frontMcpBaseSchema.shape) {
  return z
    .unknown()
    .superRefine((value, ctx) => {
      if (value === undefined) return;
      const issues = frontMcpBaseSchema.shape[key].safeParse(value).error?.issues ?? [];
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
  redis: frontMcpBaseSchema.shape.redis,
  sqlite: frontMcpBaseSchema.shape.sqlite,
  jobs: frontMcpBaseSchema.shape.jobs,
  tasks: frontMcpBaseSchema.shape.tasks,
  events: frontMcpBaseSchema.shape.events,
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
