import 'reflect-metadata';

import type { PublicAccessConfig } from '@frontmcp/auth';
import { createGuardManager, type GuardConfig, type GuardManager } from '@frontmcp/guard';
import { type EventStore } from '@frontmcp/protocol';
import {
  acknowledgeMemoryStorage,
  getEnvFlag,
  getMachineId,
  getRuntimeContext,
  isEdgeRuntime,
  mkdir,
} from '@frontmcp/utils';

import AdapterRegistry from '../adapter/adapter.registry';
import AgentRegistry from '../agent/agent.registry';
import type { AgentScope } from '../agent/agent.scope';
import AppRegistry from '../app/app.registry';
import type { AuthUiRegistry } from '../auth/auth-ui';
import { AuthRegistry, type PrimaryAuthFactory } from '../auth/auth.registry';
import { DirectPublicAuth } from '../auth/direct-public-auth';
import { dpopOptionsOf } from '../auth/dpop-binding';
import { type LocalPrimaryAuth } from '../auth/instances/instance.local-primary-auth';
import { warnSharedPublicAccessNames } from '../auth/public-access.utils';
import { layoutScopeOf, signInIssuerOf, userStoreIssuerOf } from '../auth/user-store-issuer';
import { CREDENTIAL_CHANGES } from '../auth/vault/credential-changes.token';
import { type ChannelNotificationService } from '../channel/channel-notification.service';
import type ChannelRegistry from '../channel/channel.registry';
import { normalizeChannel } from '../channel/channel.utils';
import { type ChannelEventBus } from '../channel/sources/app-event.source';
import {
  EventPublisher,
  expandProtocolConfig,
  FrontMcpLogger,
  FrontMcpServer,
  isOrchestratedMode,
  ProviderScope,
  ScopeEntry,
  type AppJobEntries,
  type EntryOwnerRef,
  type FlowInputOf,
  type FlowName,
  type FlowOutputOf,
  type FlowType,
  type FrontMcpAuth,
  type HealthProbeDefinition,
  type LateAppRegistries,
  type LateEntryKind,
  type PublicAuthOptions,
  type ScopeRecord,
  type ServerRequest,
  type Token,
  type ToolEntry,
  type Type,
  type WidgetServingMode,
} from '../common';
import { type ChannelType } from '../common/interfaces/channel.interface';
import { type EventType } from '../common/interfaces/event.interface';
import { type JobType } from '../common/interfaces/job.interface';
import { type WorkflowType } from '../common/interfaces/workflow.interface';
import { type ChannelsConfigOptions } from '../common/metadata/channel.metadata';
import { EVENT_PUBLISHER } from '../common/tokens/event.tokens';
import { resolveDefaultSqlitePath, type SqliteOptionsInput } from '../common/types/options/sqlite';
import { createHeaderForwarder } from '../common/utils/forward-headers.utils';
import { resolveEntryPath } from '../common/utils/path.utils';
import { chosenKeyPrefix, serverKeyPart, sessionKeysPrefix } from '../common/utils/server-keys.utils';
import CompleteFlow from '../completion/flows/complete.flow';
import { FrontMcpContextProvider, FrontMcpContextStorage } from '../context';
import { proxyTrustOf } from '../context/metadata.utils';
import type { ElicitationStore } from '../elicitation';
import type { PersistentQuestions } from '../elicitation/questions/question-scope.helper';
import type { ElicitationStoreResult } from '../elicitation/store/elicitation-store.factory';
import { FlowExitedWithoutOutputError, InternalMcpError, InvalidToolUiConfigError } from '../errors';
import { PluginConfiguredTwiceError, UnenforcedMetadataError } from '../errors/plugin.errors';
import type EventRegistry from '../event/event.registry';
import { normalizeEvent } from '../event/event.utils';
import type { FileTransfers } from '../files/file-transfers';
import FlowRegistry from '../flows/flow.registry';
import { mayOmitArgument } from '../front-mcp/authorities-missing-values.check';
import { assertEntryAuthorities, type EntryAuthorities } from '../front-mcp/authorities-rules.check';
import { backgroundRunHostOf } from '../front-mcp/background-run-host.flag';
import { isEntryServer, isJobWorker } from '../front-mcp/detached-job.flag';
import { isDirectOnly } from '../front-mcp/direct-only.flag';
import { FrontMcpConfig } from '../front-mcp/front-mcp.tokens';
import type { HaManager } from '../ha';
import type { HealthService } from '../health';
import { checkHookOrder, hookRunsOf } from '../hooks/hook-order';
import HookRegistry from '../hooks/hook.registry';
import { declaredProviderHooks, normalizeHooksFromCls } from '../hooks/hooks.utils';
import { type JobExecutionManager } from '../job/execution/job-execution.manager';
import type { JobsConfig, WorkflowEventListening } from '../job/job-scope.helper';
import type JobRegistry from '../job/job.registry';
import { normalizeJob } from '../job/job.utils';
import { type JobDefinitionStore } from '../job/store/job-definition.interface';
import { type JobStateStore } from '../job/store/job-state.interface';
import SetLevelFlow from '../logging/flows/set-level.flow';
import { describeBudgetOverruns } from '../manifest/instructions-budget.check';
import { NotificationService } from '../notification';
import { OffloadService } from '../offload/offload.service';
import {
  agentToolMetadata,
  findUnenforcedJobMetadata,
  findUnenforcedMetadata,
} from '../plugin/enforced-metadata.check';
import PluginRegistry, { type PluginScopeInfo } from '../plugin/plugin.registry';
import PromptRegistry from '../prompt/prompt.registry';
import { serverProvidersOn } from '../provider/borrow-providers';
import ProviderRegistry from '../provider/provider.registry';
import { splitServerProviders } from '../provider/server-providers';
import { ServerReadinessProbes } from '../provider/server-readiness-probes';
import type { McpClientService } from '../remote-mcp';
import { MaterializedResources } from '../resource/materialized/materialized-resources';
import ResourceRegistry from '../resource/resource.registry';
import type { HttpRouteRegistrar, RegisteredHttpRoute } from '../server/custom-routes.helper';
import { SkillValidationError } from '../skill/errors/skill-validation.error';
import type { SkillSessionManager } from '../skill/session';
import {
  pluginsRegisterDynamicSkills,
  registerSkillCapabilities,
  serveSkillMethods,
} from '../skill/skill-scope.helper';
import SkillRegistry from '../skill/skill.registry';
import { isCloudflareStorage } from '../storage/cloudflare-storage';
import { LiveSurface } from '../surface/live-surface';
import type { InProcessTaskRunner, TaskRegistry, TaskStore, TaskStoreResult } from '../task';
import type { HandedOverTasks } from '../task/helpers/handed-over-tasks';
import { takeRunLimits } from '../task/helpers/run-limits';
import { resolvesToUpstashTaskBackend } from '../task/store/task-backend.utils';
import type { IdempotencyLedger } from '../tool/idempotency/idempotency-ledger';
import { describeUnlistedOutputSchemas } from '../tool/tool-output-policy';
import { ToolInstance } from '../tool/tool.instance';
import ToolRegistry from '../tool/tool.registry';
import { normalizeTool } from '../tool/tool.utils';
import { toolServingMode } from '../tool/ui/serving-mode-default';
import { hasUIConfig, ToolUIRegistry, widgetToolOf } from '../tool/ui/ui-shared';
import { toolSwitchForRoutes } from '../tool/ui/widget-access';
import type { RedisTransportBus } from '../transport/bus';
import { warnIfRequestStateKeyNotShared } from '../transport/mcp-20260728/request-state';
import type { SessionRelayHandle } from '../transport/relay/relay-scope.helper';
import type { TransportService } from '../transport/transport.registry';
import type WorkflowRegistry from '../workflow/workflow.registry';
import {
  guardStorageInBrowser,
  pluginStoresInMemory,
  refuseServerStoresInBrowser,
  refuseStoresInBrowser,
} from './browser-stores';
import { devEventsObservabilityConfig, listsObservabilityPlugin } from './dev-events-observability';
import { eventPublisherProviders } from './event-publisher.providers';
import { warnIfUnknownFutureFlags } from './future-flags.check';
import { type InMemoryStore } from './memory-state';
import { registerServerEntries } from './server-entries.helper';
import { isRouteRequestWithoutSession } from './sessionless-request';
import { reportStartup } from './startup-report.helper';

/**
 * Flows the web-fetch adapter must NOT auto-dispatch by HTTP match: `http:request`
 * is run directly for the MCP entry path, so excluding it avoids double-handling.
 */
const SCOPE_NON_DISPATCHABLE_FLOWS: ReadonlySet<string> = new Set(['http:request']);

/** `start`, which `forget` drops when it fails, so the next caller starts it again. */
function keptUntilFailure(start: Promise<void>, forget: () => void): Promise<void> {
  return start.catch((error: unknown) => {
    forget();
    throw error;
  });
}

/** Jobs and workflows an app loaded itself, and how to unregister them once they are registered. */
interface ServedAppJobs {
  entries: AppJobEntries;
  unregister?: () => void;
}

/** The registries whose entries declare `authorities`: a scope's or an app's, or an agent's private scope's (no skills). */
type AuthoritiesRegistries = Omit<LateAppRegistries, 'id' | 'skills'> & Partial<Pick<LateAppRegistries, 'skills'>>;

/**
 * The entries of these registries that declare `authorities`, hidden ones included, labelled for startup errors:
 * tools, resources and resource templates, prompts, skills, and agents with the entries of each agent's private
 * scope (its tools, resources, prompts and nested agents, at any depth), which run for the caller the agent runs for.
 */
function entriesWithAuthorities(registries: AuthoritiesRegistries, agentPath = ''): EntryAuthorities[] {
  const entries: EntryAuthorities[] = [];
  const add = (kind: string, name: string, metadata: unknown) => {
    const authorities = (metadata as Record<string, unknown> | undefined)?.['authorities'];
    if (authorities !== undefined && authorities !== null && authorities !== false) {
      entries.push({
        label: `${kind} "${agentPath}${name}"`,
        authorities,
        mayOmit: (argument) => mayOmitArgument(metadata, argument),
      });
    }
  };

  for (const tool of registries.tools.getTools(true)) add('Tool', tool.name, tool.metadata);
  for (const resource of registries.resources.getResources(true)) add('Resource', resource.name, resource.metadata);
  for (const template of registries.resources.getResourceTemplates()) {
    add('Resource template', template.name, template.metadata);
  }
  for (const prompt of registries.prompts.getPrompts(true)) add('Prompt', prompt.name, prompt.metadata);
  for (const agent of registries.agents.getAgents(true)) {
    add('Agent', agent.name, agent.metadata);
    const agentScope = (agent as { getAgentScope?: () => AgentScope | null }).getAgentScope?.();
    if (!agentScope) {
      for (const metadata of agentToolMetadata(agent)) add('Tool', `${agent.name}.${metadata.name}`, metadata);
      continue;
    }
    const { tools, resources, prompts, agents } = agentScope;
    entries.push(...entriesWithAuthorities({ tools, resources, prompts, agents }, `${agentPath}${agent.name}.`));
  }
  // Hidden skills included: a hidden skill with authorities is still enforced on direct load/read.
  for (const skill of registries.skills?.getSkills(true) ?? []) add('Skill', skill.name, skill.metadata);
  return entries;
}

export class Scope extends ScopeEntry {
  readonly id: string;
  private readonly globalProviders: ProviderRegistry;
  readonly logger: FrontMcpLogger;

  private readonly scopeProviders: ProviderRegistry;
  private scopeAuth: AuthRegistry;
  private scopeFlows: FlowRegistry;
  private scopeApps: AppRegistry;
  private scopeHooks: HookRegistry;
  private scopeTools: ToolRegistry;
  private scopeResources: ResourceRegistry;
  private scopePrompts: PromptRegistry;
  private scopeAgents: AgentRegistry;
  private scopeSkills: SkillRegistry;
  private scopePlugins?: PluginRegistry;

  /** Undefined in a direct-only scope, which serves no HTTP. */
  transportService: TransportService | undefined; // TODO: migrate transport service to transport.registry
  notificationService: NotificationService;
  private liveSurface?: LiveSurface;
  declare haManager?: HaManager;
  /** ioredis client owned by the HA manager and transport bus; closed in shutdown(). */
  private haRedisClient?: { quit(): Promise<unknown>; disconnect(): void };
  /** Dedicated ioredis connection for the HA relay channel subscription; closed in shutdown(). */
  private haSubscriberClient?: { quit(): Promise<unknown>; disconnect(): void };
  /** Distributed session registry (distributed deployments with HA only). */
  private transportBus?: RedisTransportBus;
  /** Request relay between nodes (distributed deployments with HA only). */
  private sessionRelayHandle?: SessionRelayHandle;
  private toolUIRegistry: ToolUIRegistry;
  private authUiRegistry?: AuthUiRegistry;
  readonly entryPath: string;
  readonly routeBase: string;
  readonly orchestrated: boolean = false;

  override readonly server: FrontMcpServer;

  /** The HTTP routes this scope registered (`http.routes`, channel webhooks), in order. */
  private readonly registeredHttpRoutes: RegisteredHttpRoute[] = [];

  /** Records each route for adapters without a route server (the web-fetch handler), and mounts it on the host. */
  private readonly httpRouteRegistrar: HttpRouteRegistrar = {
    registerRoute: (method, path, handler) => {
      this.registeredHttpRoutes.push({ method, path, handler });
      return this.server.registerRoute(method, path, handler);
    },
  };

  /** Lazy-initialized elicitation store for distributed elicitation support */
  private _elicitationStore?: ElicitationStore;
  private idempotencySqlite?: SqliteOptionsInput & { path: string };
  private idempotencyLedgerPromise?: Promise<IdempotencyLedger>;
  /** Backend type for the elicitation store (used by the orphan-sqlite WARN guard). */
  private elicitationBackendType?: ElicitationStoreResult['type'];
  private _persistentQuestions?: PersistentQuestions;

  /** The MCP files extension, when `files` is set. */
  private _files?: FileTransfers;
  /** Task store for MCP 2025-11-25 background tasks (optional). */
  private _taskStore?: TaskStore;
  /** Backend type for the task store (used by the orphan-sqlite WARN guard). */
  private taskBackendType?: TaskStoreResult['type'];

  /** Per-process task registry (AbortControllers + capability projection). */
  private _taskRegistry?: TaskRegistry;

  /** Optional skill session manager for tool authorization enforcement */
  private _skillSession?: SkillSessionManager;
  /** The client of the scope's remote apps, made by the first one (see `mcpClientServiceOf`). */
  mcpClientService?: McpClientService;
  /** Set once the `agents:call-agent` flow is registered, or being registered. */
  private agentCallsServed?: Promise<void>;
  /** Set once the scope serves skills: from startup, or since an app added the first one. */
  private skillsServed?: Promise<void>;
  /** The jobs and workflows apps loaded themselves before startup decided whether the job system runs. */
  private readonly pendingAppJobs: ServedAppJobs[] = [];
  /** Whether startup has decided whether the job system runs. */
  private jobsDecided = false;
  /**
   * The top-level SQLite startup resolved, for a job system an app's jobs start later and the claims of signed requests.
   * @internal
   */
  topLevelSqlite?: SqliteOptionsInput & { path: string };
  /**
   * Whether the sessions, tasks, questions, jobs or claims of signed requests are kept in the top-level SQLite.
   * @internal
   */
  topLevelSqliteUsed = false;
  /** The start of a job system the first jobs an app loaded after startup brought. */
  private lateJobsStart?: Promise<void>;

  /** EventStore for SSE resumability support (optional) */
  private _eventStore?: EventStore;
  private eventStoreInMemory = false;
  private jobsInMemory = false;

  /** Job/workflow registries and execution (optional) */
  private _scopeJobs?: JobRegistry;
  private _scopeWorkflows?: WorkflowRegistry;
  private _jobExecutionManager?: JobExecutionManager;
  private _jobStateStore?: JobStateStore;
  private _jobDefinitionStore?: JobDefinitionStore;

  /** Guard manager for rate limiting, concurrency, IP filtering (optional) */
  private _rateLimitManager?: GuardManager;
  private _publicAccessGuard?: GuardManager;
  /** The guard setup of the lazy apps loaded so far, which the next one waits for. */
  private lateGuardSetup: Promise<void> = Promise.resolve();

  /** Authorities engine for RBAC/ABAC/ReBAC enforcement (optional) */
  private _authoritiesEngine?: import('@frontmcp/auth').AuthoritiesEngine;
  private _authoritiesContextBuilder?: import('@frontmcp/auth').AuthoritiesContextBuilder;
  /** {@link signInIssuer}, read from the server's configuration once. */
  private signIn?: { issuer: string | undefined };
  private _authoritiesScopeMapping?: import('@frontmcp/auth').AuthoritiesScopeMapping;

  /** Server-level adapters (`@FrontMcp({ adapters })`), optional */
  private scopeAdapters?: AdapterRegistry;

  /** Channel system (optional) */
  private _scopeChannels?: ChannelRegistry;
  private _channelNotificationService?: ChannelNotificationService;
  private _channelEventBus?: ChannelEventBus;
  private _workflowEvents?: WorkflowEventListening;
  private _channelTeardown?: () => Promise<void>;

  /** Event system (optional) */
  private _scopeEvents?: EventRegistry;

  /** Health service for liveness and readiness probes (optional) */
  private _healthService?: HealthService;

  /** The server's providers shared by every scope, built before them; undefined when this scope builds them all. */
  private readonly sharedServerProviders?: ProviderRegistry;

  /** The readiness checks of the shared server providers (a shared `@Duty` or `@Worker`), run on this scope's `/readyz`. */
  private readonly serverReadinessProbes?: ServerReadinessProbes;

  /** The checks added to this scope, then the shared server providers' ones. */
  override get healthProbes(): readonly HealthProbeDefinition[] {
    const own = super.healthProbes;
    const shared = this.serverReadinessProbes?.list ?? [];
    return shared.length === 0 ? own : [...own, ...shared];
  }

  /** CLI mode flag — skips non-essential initialization for faster startup */
  private readonly cliMode: boolean;
  /** Whether calls are held to rate and concurrency limits: not in the CLI, but in the task worker of a server. */
  private readonly holdsLimits: boolean;

  /** Served in process only (`createDirect()`, `connect()`): no HTTP transport, routes, health checks or OAuth flows */
  private readonly directOnly: boolean;

  /**
   * @param serverProviders - The server's shared providers (`@FrontMcp({ providers })`), built once before any scope;
   *   this scope's providers are built below them. Without it, every server provider is built in this scope.
   */
  constructor(rec: ScopeRecord, globalProviders: ProviderRegistry, serverProviders?: ProviderRegistry) {
    super(rec, rec.provide);
    this.id = rec.metadata.id;
    this.logger = globalProviders.get(FrontMcpLogger).child('FrontMcp.MultiAppScope');
    this.globalProviders = globalProviders;
    this.server = this.globalProviders.get(FrontMcpServer);
    this.entryPath = resolveEntryPath(rec.metadata.http?.entryPath);

    if (rec.kind === 'SPLIT_BY_APP') {
      this.routeBase = `/${rec.metadata.id}`;
    } else {
      this.routeBase = '';
    }

    // Check if CLI mode was requested (set by FrontMcpInstance.createForCli)
    this.cliMode = !!(rec.metadata as unknown as Record<string, unknown>)['__cliMode'];
    this.holdsLimits = !this.cliMode || !!(rec.metadata as unknown as Record<string, unknown>)['__taskWorkerLimits'];
    this.directOnly = isDirectOnly(rec.metadata);

    // Pass distributed config to ProviderRegistry for serverless/multi-instance support
    const distributedMode = rec.metadata.transport?.distributedMode;
    const providerCaching = rec.metadata.transport?.providerCaching;
    // Register `@FrontMcp({ providers })` into the scope's provider list so the
    // existing parent-chain lookup in ProviderRegistry makes them visible to
    // every `@App` tool/resource/prompt/skill (issue #403).
    //
    // Ordering matters: ProviderRegistry#buildMap uses `Map.set(provide, rec)`,
    // which is last-write-wins. User providers MUST come BEFORE the framework
    // defaults so that the defaults (Scope, ScopeEntry, FrontMcpLogger,
    // FrontMcpContextStorage, FrontMcpContextProvider) write last and cannot
    // be accidentally shadowed by a user provider that happens to declare the
    // same token.
    // On a container, the server-level providers it built are used as they are, and its others are added.
    // The server builds its shared providers once, before any scope (`serverProviders`), and each scope builds
    // below them only those that stay per endpoint: `perEndpoint: true`, and those built per request.
    const declared = serverProvidersOn(rec.metadata.providers ?? [], globalProviders.container);
    const split = splitServerProviders(declared, Scope.frameworkTokens);
    const userProviders = serverProviders ? [...split.perEndpoint, ...split.framework] : declared;
    this.sharedServerProviders = serverProviders;
    this.serverReadinessProbes = serverProviders && serverReadinessProbesIn(serverProviders);
    this.scopeProviders = new ProviderRegistry(
      [...userProviders, ...this.defaultScopeProviders],
      serverProviders ?? globalProviders,
      { distributedMode, providerCaching },
    );
    this.ready = this.initialize();
  }

  protected async initialize(): Promise<void> {
    const startedAt = Date.now();
    if (this.acceptsMemory) acknowledgeMemoryStorage();
    await this.scopeProviders.ready;

    const scopeRef: EntryOwnerRef = { kind: 'scope', id: this.id, ref: Scope };
    const scopeProviders = this.scopeProviders;
    const perf = getEnvFlag('FRONTMCP_PERF');
    const t0 = perf ? performance.now() : 0;
    const mark = perf
      ? (label: string) => this.logger.info(`[PERF] ${label}: ${(performance.now() - t0).toFixed(1)}ms`)
      : () => {};

    // A browser has no TCP socket for Redis and no file for SQLite: refused here, before any store opens
    await refuseStoresInBrowser(this.metadata);

    const httpServing = this.directOnly ? undefined : await import('./http-scope.helper.js');
    const createPrimaryAuth = await this.primaryAuthFactory();

    // ═══ BATCH 1: Independent registries (parallel) ═══
    // These only depend on scopeProviders — no cross-registry dependencies.
    this.scopeHooks = new HookRegistry(scopeProviders, []);
    this.scopeFlows = new FlowRegistry(
      scopeProviders,
      httpServing ? [httpServing.HttpRouteFlow, httpServing.HttpRequestFlow, httpServing.HttpIpFilterFlow] : [],
    );
    this.scopeAuth = new AuthRegistry(this, scopeProviders, [], scopeRef, this.metadata.auth, createPrimaryAuth);
    this.scopeApps = new AppRegistry(this.scopeProviders, this.metadata.apps, scopeRef);
    this.logger.info(`Initializing ${this.metadata.apps.length} app(s)...`);

    // HA Manager (conditional — only in distributed deployment mode)
    // Must be created before TransportService so the bus can be passed to it.
    const transportConfig = this.metadata.transport;
    const isDistributed = getRuntimeContext().deployment === 'distributed';
    if (isDistributed && this.metadata.redis && !this.cliMode && !this.directOnly) {
      const ha = await import('../ha/index.js');
      try {
        const haRedis = this.createHaRedisClient(ha);
        // The relay channel needs its own connection: a subscribed ioredis client runs no other commands.
        const haSubscriber = this.createHaRedisClient(ha, 'ha-subscriber');
        this.haManager = ha.HaManager.create({
          redis: haRedis as never,
          pubsubPublisher: haRedis as never,
          pubsubSubscriber: haSubscriber as never,
          nodeId: getMachineId(),
          config: { redisKeyPrefix: `${this.haKeysPrefix()}ha:`, ...ha.resolveHaConfigFromEnv() },
          logger: this.logger,
        });
        await this.haManager.start();
        this.logger.info('[HA] Manager started for distributed deployment');
      } catch (err) {
        this.logger.warn('[HA] Failed to start HA manager — running without HA', { error: err });
        this.haManager = undefined;
        await this.closeHaRedisClient();
      }
    }

    // Transport bus (distributed mode only — requires HA Manager + Redis)
    let transportBus: RedisTransportBus | undefined;
    if (this.haManager && this.haRedisClient && isDistributed) {
      const bus = await import('../transport/bus/index.js');
      const haConfig = this.haManager.getConfig();
      transportBus = new bus.RedisTransportBus(this.haRedisClient as never, getMachineId(), {
        keyPrefix: `${this.haKeysPrefix()}bus:`,
        haKeyPrefix: haConfig.redisKeyPrefix,
        retryAfterSeconds: Math.ceil(haConfig.heartbeatTtlMs / 1000),
        logger: this.logger,
      });
      this.transportBus = transportBus;
      this.logger.info('[HA] Transport bus created for distributed session routing');
    }

    // Resolve top-level sqlite once (issue #401 — review-driven path policy):
    // if the user set `sqlite: {}` without a path, the resolver fills in
    //   dev+node+non-CLI → <projectRoot>/dist/sessions.sqlite
    //   prod or CLI      → ~/.{info.name}/sessions.sqlite
    // The resolved config flows into transport persistence + tasks +
    // elicitation so every consumer sees the same path.
    const resolvedTopLevelSqlite = await this.resolveTopLevelSqlite();
    this.idempotencySqlite = resolvedTopLevelSqlite;

    // TransportService — pass the bus for distributed mode.
    // Auto-thread top-level `sqlite` into transport persistence when the user
    // hasn't explicitly configured `transport.persistence` (issue #401).
    // A top-level `redis` was already threaded into `persistence` when the
    // config was parsed (`applyAutoTransportPersistence`), so it wins here.
    let effectivePersistence = transportConfig?.persistence;
    if (effectivePersistence === undefined && resolvedTopLevelSqlite) {
      effectivePersistence = { sqlite: resolvedTopLevelSqlite };
    }
    if (httpServing) {
      const service = new httpServing.TransportService(this, effectivePersistence, transportBus);
      this.transportService = service;
      this.onDispose(() => service.destroy());
      httpServing.loadStreamableHttpTransportOnStart(this);
    }
    warnIfRequestStateKeyNotShared({ logger: this.logger, metadata: this.metadata });
    warnIfUnknownFutureFlags({ logger: this.logger, future: this.metadata.future });

    // Orphan session scanner (distributed mode only — scans for dead-pod sessions).
    // A claimed session is re-advertised on the bus, so every node relays its requests here.
    const transportService = this.transportService;
    if (this.haManager && isDistributed && transportService?.getBackendKind() === 'redis') {
      this.haManager.startOrphanScanner({
        sessionKeyPrefix: transportService.getSessionKeyPrefix(),
        onOrphan: (sessionId, previousNodeId, session) =>
          transportService.adoptClaimedSession(sessionId, previousNodeId, session),
      });
    }

    // Serverless SSE warning
    if (getRuntimeContext().deployment === 'serverless') {
      const protocolCfg = transportConfig?.protocol;
      const hasSSE = typeof protocolCfg === 'string' ? protocolCfg !== 'stateless-api' : protocolCfg?.sse === true;
      if (hasSSE) {
        // 'legacy' is the default: a server that chose no protocol has nothing to be warned of
        this.logger[protocolCfg === 'legacy' ? 'info' : 'warn'](
          '[Deployment] SSE transport is not supported in serverless deployments. ' +
            'Consider using protocol: "stateless-api" for serverless targets.',
        );
      }
    }

    // EventStore (conditional, skipped in CLI mode)
    // In distributed mode, auto-enable Redis event store for cross-pod SSE resumability
    const effectiveEventStoreConfig =
      transportConfig?.eventStore ??
      (isDistributed && this.metadata.redis && !this.cliMode && !this.directOnly
        ? { enabled: true, provider: 'redis' as const, redis: this.metadata.redis }
        : undefined);
    if (effectiveEventStoreConfig?.enabled && !this.cliMode && !this.directOnly) {
      const { createEventStore } = await import('../transport/event-stores/index.js');
      const { eventStore } = createEventStore(effectiveEventStoreConfig, this.logger);
      this._eventStore = eventStore;
      this.eventStoreInMemory = (effectiveEventStoreConfig.provider ?? 'memory') === 'memory';
      this.logger.info('EventStore initialized for SSE resumability', {
        provider: effectiveEventStoreConfig.provider ?? 'memory',
        autoEnabled: !transportConfig?.eventStore && isDistributed,
      });
    }

    // Elicitation store: in CLI mode it stays in memory, since the process asks its own user and ends with the command
    const elicitationConfigured = this.metadata.elicitation?.enabled === true;
    const elicitationEnabled = elicitationConfigured && !this.cliMode;
    const elicitationPromise = elicitationConfigured
      ? (async () => {
          const inheritedRedis = this.metadata.elicitation?.redis ?? this.metadata.redis;
          // `elicitation.store: false` keeps the elicitation state in memory; persistent questions follow their own storage
          const elicitationInMemory = this.cliMode || this.metadata.elicitation?.store === false;
          const elicitationRedis = elicitationInMemory ? undefined : inheritedRedis;
          // Top-level `sqlite` is the fallback when no Redis source is configured (issue #401).
          const elicitationSqlite = elicitationInMemory || elicitationRedis ? undefined : resolvedTopLevelSqlite;
          const persistent = this.cliMode ? undefined : this.metadata.elicitation?.persistent;
          const questionsHelper = persistent
            ? await import('../elicitation/questions/question-scope.helper.js')
            : undefined;
          const onEdgeRuntime = isEdgeRuntime();
          // Checked before either store opens: on an edge runtime, persistent questions fail startup with the reason.
          // A Redis named only for persistent questions keeps the elicitation state too, and on an edge runtime so does
          // a Cloudflare store; other question stores (memory, sqlite) stay theirs alone.
          const questionsStorage = questionsHelper?.persistentQuestionsSettings(persistent, onEdgeRuntime).storage;
          const isSharedStorage =
            questionsStorage?.type === 'redis' || (onEdgeRuntime && isCloudflareStorage(questionsStorage?.type));
          const sharedStorage =
            !elicitationInMemory && !elicitationRedis && isSharedStorage ? questionsStorage : undefined;
          // Servers that share a store keep their elicitation state apart, unless the host chose the prefix
          const keyPrefix =
            chosenKeyPrefix(elicitationRedis?.keyPrefix) ?? `mcp:elicit:${serverKeyPart(this.metadata.info.name)}:`;
          const { createElicitationStore } = await import('../elicitation/store/elicitation-store.factory.js');
          const {
            store: elicitStore,
            type: elicitType,
            storage: elicitStorage,
          } = await createElicitationStore({
            redis: elicitationRedis,
            storage: elicitationInMemory ? { type: 'memory' } : sharedStorage,
            sqlite: elicitationSqlite,
            keyPrefix,
            logger: this.logger,
            isEdgeRuntime: onEdgeRuntime,
          });
          this._elicitationStore = elicitStore;
          this.elicitationBackendType = elicitType;
          if (elicitStorage) {
            // The scope opened this storage, so it closes it: a Redis connection left open outlives the scope
            this.onDispose(async () => {
              await elicitStore.destroy?.();
              await elicitStorage.disconnect();
            });
          }
          if (questionsHelper) {
            const questions = await questionsHelper.openPersistentQuestions({
              persistent,
              serverName: this.metadata.info.name,
              redis: inheritedRedis,
              sqlite: resolvedTopLevelSqlite,
              onEdgeRuntime,
              logger: this.logger,
            });
            if (questions) {
              this._persistentQuestions = {
                ...questions,
                sessionEndCheck: (sessionId) => this.transportService?.sessionEndCheck(sessionId),
              };
              this.onDispose(() => questions.store.close());
            }
          }
        })()
      : undefined;

    // Tasks store + registry (MCP 2025-11-25 background tasks).
    //
    // Mode selection:
    //  - Long-lived Node server: always allocate. Runner = InProcessTaskRunner.
    //  - CLI host: allocate only when a persistent backend is configured
    //    (tasks.sqlite or tasks.redis) — tasks MUST outlive a single CLI
    //    invocation. Runner = CliTaskRunner (spawns detached workers).
    //  - Task worker (re-invoked by CliTaskRunner): allocate store, use
    //    InProcessTaskRunner because we ARE the worker now.
    //  - Edge runtime: skip unless explicitly asked for (see below).
    const tasksConfig = this.metadata.tasks;
    // `tasks.store: false` keeps tasks in memory: they take neither the top-level redis nor sqlite
    const tasksInMemory = tasksConfig?.store === false;
    const tasksMemoryStorage = tasksInMemory ? { type: 'memory' as const } : tasksConfig?.storage;
    const serverRedisForTasks = tasksInMemory ? undefined : this.metadata.redis;
    const serverSqliteForTasks = tasksInMemory ? undefined : resolvedTopLevelSqlite;
    const tasksExplicitlyDisabled = tasksConfig?.enabled === false;
    const tasksExplicitlyEnabled = tasksConfig?.enabled === true;
    const isTaskWorker = !!(this.metadata as unknown as Record<string, unknown>)['__taskWorkerMode'];
    const tasksSharedStorage =
      tasksMemoryStorage && tasksMemoryStorage.type !== 'memory' ? tasksMemoryStorage : undefined;
    const tasksRedis = tasksConfig?.redis ?? serverRedisForTasks;
    // An explicit `tasks.sqlite` always wins; the top-level `sqlite` backs tasks only when neither a redis source nor
    // `tasks.storage` names their store, so two backends never reach createTaskStore (issue #401 review).
    const tasksSqlite = tasksConfig?.sqlite ?? (tasksRedis || tasksMemoryStorage ? undefined : serverSqliteForTasks);
    const hasPersistentBackend = Boolean(
      tasksConfig?.sqlite || tasksConfig?.redis || tasksSharedStorage || serverRedisForTasks || tasksSqlite,
    );
    const tasksEnabledForCli = this.cliMode && hasPersistentBackend;

    // Issue #538 — task init was opt-OUT, so a server that never declared a
    // task still ran `createTaskStore()`, which refuses any non-distributed
    // store on an edge runtime. The throw landed inside per-request scope
    // initialization, so a default `frontmcp create --target cloudflare`
    // worker answered 500 to EVERY request, /healthz included, and the error
    // text sent users to provision a Redis they did not need.
    //
    // On edge, tasks are now skipped unless the config asks for them: the
    // in-process runner cannot outlive the response there anyway, so an
    // unusable feature is turned off rather than taking the server down.
    // An explicit `tasks: { enabled: true }` still initializes — and still
    // throws without a distributed store — because that was a real request.
    const hasDistributedTaskBackend = Boolean(tasksSharedStorage ?? tasksConfig?.redis ?? serverRedisForTasks);
    const onEdgeRuntime = isEdgeRuntime();
    const backgroundRunHost = backgroundRunHostOf(this.metadata);
    const tasksNeedRunHost = onEdgeRuntime || backgroundRunHost !== undefined;
    const tasksUnavailableOnEdge =
      tasksNeedRunHost && !tasksExplicitlyEnabled && !(backgroundRunHost && hasDistributedTaskBackend);
    const handedOverTasksPromise = tasksNeedRunHost
      ? import('../task/helpers/handed-over-tasks.js').then(({ handedOverTasksOf }) =>
          handedOverTasksOf(this, backgroundRunHost, hasDistributedTaskBackend),
        )
      : undefined;

    // The redis option's Upstash store runs without pub/sub, so it cannot back tasks. Unless tasks
    // were explicitly requested, skip them instead of crashing startup (#646).
    const tasksUnavailableOnUpstash =
      !tasksExplicitlyEnabled && !tasksSqlite && resolvesToUpstashTaskBackend(tasksRedis, tasksMemoryStorage);
    if (tasksUnavailableOnUpstash && !tasksExplicitlyDisabled) {
      this.logger.warn(
        "[tasks] Background tasks are disabled: the redis option's Upstash store runs without pub/sub, which " +
          'task results and cancellation require. Serving without tasks. Configure `tasks.redis` with Redis, or ' +
          "`tasks.storage: { type: 'upstash', upstash: { enablePubSub: true } }`, to enable them.",
      );
    }

    const shouldInitTasks =
      !tasksExplicitlyDisabled &&
      !tasksUnavailableOnEdge &&
      !tasksUnavailableOnUpstash &&
      (!this.cliMode || tasksEnabledForCli || isTaskWorker);

    const useCliRunner = !isTaskWorker && tasksConfig?.runner === 'cli';
    let taskModule: typeof import('../task/task-scope.runtime.js') | undefined;
    let cliTaskRunner: typeof import('../task/helpers/cli-task-runner.js').CliTaskRunner | undefined;
    let handedOverTasks: HandedOverTasks | undefined;
    const tasksPromise = shouldInitTasks
      ? (async () => {
          handedOverTasks = await handedOverTasksPromise;
          taskModule = await import('../task/task-scope.runtime.js');
          if (useCliRunner) cliTaskRunner = (await import('../task/helpers/cli-task-runner.js')).CliTaskRunner;
          const chosenPrefix = tasksConfig?.keyPrefix ?? 'mcp:task:';
          // In a Cloudflare store each endpoint of each server has its own tasks
          const tasksKeyPrefix = isCloudflareStorage(tasksMemoryStorage?.type)
            ? `${chosenPrefix}${serverKeyPart(JSON.stringify([this.metadata.info.name, this.id]))}:`
            : chosenPrefix;
          const {
            store: taskStore,
            type: taskType,
            storage: taskStorage,
          } = await taskModule.createTaskStore({
            storage: tasksMemoryStorage,
            redis: tasksRedis,
            sqlite: tasksSqlite,
            keyPrefix: tasksKeyPrefix,
            logger: this.logger,
            isEdgeRuntime: onEdgeRuntime,
            listFrom: tasksConfig?.listFrom,
            maxTtlMs: tasksConfig?.maxTtlMs,
          });
          this._taskStore = taskStore;
          this.onDispose(async () => {
            await taskStore.destroy?.();
            await taskStorage?.disconnect();
          });
          this.taskBackendType = taskType;
          this._taskRegistry = new taskModule.TaskRegistry(
            {
              enabled: tasksConfig?.enabled,
              defaultTtlMs: tasksConfig?.defaultTtlMs,
              maxTtlMs: tasksConfig?.maxTtlMs,
              defaultPollIntervalMs: tasksConfig?.defaultPollIntervalMs,
              maxConcurrentPerSession: tasksConfig?.maxConcurrentPerSession,
              keyPrefix: tasksConfig?.keyPrefix,
              strict: tasksConfig?.strict,
              sqlite: tasksConfig?.sqlite,
              cliRunnerCommand: tasksConfig?.cliRunnerCommand,
            },
            this.logger,
          );
          // Runner is attached AFTER the NotificationService is ready — see
          // the install step below (it needs access to `this.notificationService`).
        })()
      : undefined;
    // Remember whether to install a CLI runner vs in-process, deferred until
    // after the NotificationService is initialized in batch3.
    const installTaskRunner = shouldInitTasks
      ? () => {
          const tasks = taskModule;
          if (!this._taskStore || !this._taskRegistry || !tasks) return;
          // Runner selection: explicit `tasks.runner` wins; a task worker is
          // ALWAYS in-process regardless of config (it's the worker itself).
          if (useCliRunner && this.taskBackendType === 'memory') {
            // The CLI runner spawns a detached worker that HAS to read task state from a shared backend. The store
            // as resolved decides: `tasks.storage: { type: 'auto' }` with no Redis found, or a Redis that fell back,
            // is memory. Refuse at startup rather than break every task at runtime.
            throw new Error(
              '[tasks] runner: "cli" requires a persistent backend (`tasks.sqlite`, `tasks.redis`, a ' +
                '`tasks.storage` Redis, Upstash or SQLite store, or a top-level `sqlite` without ' +
                '`tasks.store: false`) — the detached worker ' +
                'cannot share an in-memory store with this host.',
            );
          }
          const localRunner = () =>
            cliTaskRunner
              ? new cliTaskRunner({
                  store: this._taskStore as TaskStore,
                  command: tasksConfig?.cliRunnerCommand,
                  logger: this.logger,
                  takeLimits: (record, { tool }) => takeRunLimits(this, record, tool),
                })
              : new tasks.InProcessTaskRunner({
                  scope: this as unknown as ConstructorParameters<typeof InProcessTaskRunner>[0]['scope'],
                  store: this._taskStore as TaskStore,
                  registry: this._taskRegistry as TaskRegistry,
                  notifier: new tasks.TaskNotifier(this.notificationService, this.logger),
                  logger: this.logger,
                });
          const runner = handedOverTasks?.runnerOf(this._taskStore, this.taskBackendType) ?? localRunner();
          this._taskRegistry.setRunner(runner);
          this.logger.info(`[tasks] runner installed: ${runner.kind}`);
        }
      : undefined;

    // Guard manager (rate limiting, concurrency, IP filter) — conditional, skipped in CLI mode
    const throttleConfig = this.metadata.throttle;
    const rateLimitPromise =
      throttleConfig?.enabled && this.holdsLimits
        ? createGuardManager({
            config: {
              ...throttleConfig,
              keyPrefix: this.guardKeyPrefix,
              storage: this.guardStorage(throttleConfig.storage),
            },
            logger: this.logger,
          }).then((mgr) => {
            this._rateLimitManager = mgr;
          })
        : undefined;

    // Await batch 1: hooks, flows, auth, apps + optional elicitation + rate limit — all in parallel
    const batch1: Promise<void>[] = [
      this.scopeHooks.ready,
      this.scopeFlows.ready,
      this.scopeAuth.ready,
      this.scopeApps.ready,
    ];
    if (elicitationPromise) batch1.push(elicitationPromise);
    if (tasksPromise) batch1.push(tasksPromise);
    if (rateLimitPromise) batch1.push(rateLimitPromise);
    await Promise.all([...batch1, handedOverTasksPromise]);
    if (
      this.scopeApps
        .getApps()
        .some(({ metadata }) => 'remoteAuth' in metadata && metadata.remoteAuth?.mode === 'enterprise')
    ) {
      const { assertEnterpriseRemotes } = await import('../remote-mcp/provider-sign-in-proofs.js');
      assertEnterpriseRemotes(this);
    }
    if (this.metadata.authProvidersVault) {
      const { registerAuthProvidersVault } = await import('../auth/vault/auth-providers.providers.js');
      const closeVaultStorage = await registerAuthProvidersVault(
        scopeProviders,
        {
          ...this.metadata.authProvidersVault,
          namespace: this.metadata.authProvidersVault.namespace ?? `authproviders:${this.serverPart}:`,
        },
        this.auth.tokenStorageAdapter,
        this.logger,
        userStoreIssuerOf(this.globalProviders.get(FrontMcpConfig), layoutScopeOf(this), this.auth.issuer),
      );
      if (closeVaultStorage) this.onDispose(closeVaultStorage);
    }
    // Hooks on `@FrontMcp({ providers })`, and on a container's other server-level ones, run for every app's entries
    const serverProviders = serverProvidersOn(this.metadata.providers ?? [], this.globalProviders.container);
    const serverHooks = [
      // The shared ones' hooks run on the one instance every scope uses
      ...(this.sharedServerProviders
        ? declaredProviderHooks(this.sharedServerProviders, serverProviders, scopeRef)
        : []),
      ...declaredProviderHooks(this.scopeProviders, serverProviders, scopeRef),
    ];
    if (serverHooks.length > 0) await this.scopeHooks.registerHooks(false, ...serverHooks);
    this.logger.verbose('HookRegistry initialized');
    this.logger.verbose('FlowRegistry initialized');
    if (this.transportService) this.logger.verbose('TransportService initialized');
    this.logger.verbose('AuthRegistry initialized');
    mark('batch1:parallel (hooks+flows+auth+apps)');

    // Issue #401 — guard against silent no-op when top-level `sqlite` is set
    // but no subsystem actually consumed it. We use the backend `type` each
    // factory returned (not mere truthiness of the store handle), so a user
    // who sets both top-level `redis` and `sqlite` still gets the warning:
    // redis wins everywhere, the stores exist, but sqlite is effectively
    // unused.
    // The jobs and the claims of signed requests, set up below, may consume it too: the unused warning waits for them
    this.topLevelSqliteUsed =
      (this.transportService?.isSessionStoreConfigured() === true &&
        this.transportService.getBackendKind() === 'sqlite') ||
      this.taskBackendType === 'sqlite' ||
      this.elicitationBackendType === 'sqlite' ||
      this._persistentQuestions?.type === 'sqlite' ||
      httpServing?.peopleKeepSessionsInSqlite(this, resolvedTopLevelSqlite) === true;

    // ═══ BATCH 2: App-dependent registries (parallel) ═══
    // These call providers.getRegistries('AppRegistry') during initialize(),
    // so AppRegistry must be fully ready before they start.
    const serverPlugins = [...(this.metadata.plugins ?? [])];
    const appPlugins = this.scopeApps
      .getApps()
      .flatMap((app) => ('plugins' in app.metadata ? (app.metadata.plugins ?? []) : []));

    // Auto-load ObservabilityPlugin when observability config is present, or for frontmcp dev's events.
    const impliedObservability =
      this.metadata.observability === undefined
        ? devEventsObservabilityConfig([...serverPlugins, ...appPlugins])
        : undefined;
    const observabilityConfig = this.metadata.observability ?? impliedObservability;
    if (observabilityConfig) {
      if (listsObservabilityPlugin(serverPlugins)) {
        throw new PluginConfiguredTwiceError('ObservabilityPlugin', 'observability');
      }
      const { observabilityPlugins } = await import('./observability-scope.helper.js');
      serverPlugins.push(
        ...observabilityPlugins({
          config: observabilityConfig,
          logger: this.logger,
          globalProviders: this.globalProviders,
          implied: impliedObservability !== undefined,
        }),
      );
    }

    if (serverPlugins.length > 0) {
      const serverPluginScopeInfo: PluginScopeInfo = {
        ownScope: this,
        parentScope: undefined,
        isStandaloneApp: false,
      };
      this.scopePlugins = new PluginRegistry(this.scopeProviders, serverPlugins, scopeRef, serverPluginScopeInfo);
    }

    // Server-level plugins must initialize BEFORE scope registries so their
    // tool/resource/prompt registries are in scopeProviders and discoverable
    // during adoption. Without this ordering, plugin tools are "orphaned".
    if (this.scopePlugins) {
      await this.scopePlugins.ready;
    }

    // `@FrontMcp({ adapters })`: the entries each adapter fetches register in this scope's providers,
    // so the scope registries below adopt them and every app serves them (#678).
    if (this.metadata.adapters?.length) {
      const scopeAdapters = new AdapterRegistry(this.scopeProviders, this.metadata.adapters);
      this.scopeAdapters = scopeAdapters;
      await scopeAdapters.ready;
      this.onDispose(() => scopeAdapters.dispose());
    }

    // `@FrontMcp({ tools, resources })`: the scope registries below adopt them, so every app serves them (#703).
    await registerServerEntries(
      this.scopeProviders,
      this.metadata,
      this.scopeApps.getApps().map((app) => app.id),
    );

    // Initialize authorities engine from metadata config (built-in, no plugin needed)
    await this.initAuthoritiesFromConfig();

    this.scopeTools = new ToolRegistry(this.scopeProviders, [], scopeRef);
    this.scopeResources = new ResourceRegistry(this.scopeProviders, [], scopeRef);
    this.scopePrompts = new PromptRegistry(this.scopeProviders, [], scopeRef);
    this.scopeAgents = new AgentRegistry(this.scopeProviders, [], scopeRef);
    const skillsConfig = this.metadata.skillsConfig;
    this.scopeSkills = new SkillRegistry(this.scopeProviders, this.metadata.skills ?? [], scopeRef, {
      ...(skillsConfig?.scoring ? { scoring: skillsConfig.scoring } : {}),
      ...(skillsConfig?.decision ? { decision: skillsConfig.decision } : {}),
      ...(skillsConfig?.embeddings && { embeddings: skillsConfig.embeddings }),
      ...(skillsConfig?.failOnInvalidSkills !== undefined && { failOnInvalidSkills: skillsConfig.failOnInvalidSkills }),
    });

    await Promise.all([
      this.scopeTools.ready,
      this.scopeResources.ready,
      this.scopePrompts.ready,
      this.scopeAgents.ready,
      this.scopeSkills.ready,
    ]);

    if (this.scopePlugins) {
      const pluginNames = this.scopePlugins.getPluginNames();
      this.logger.verbose(`PluginRegistry initialized (${pluginNames.length} plugin(s): [${pluginNames.join(', ')}])`);
    }
    const toolNames = this.scopeTools.getTools(true).map((t) => t.metadata.name);
    this.logger.verbose(`ToolRegistry initialized with initial ${toolNames.length} tool(s): [${toolNames.join(', ')}]`);
    this.logger.verbose(`ResourceRegistry initialized (${this.scopeResources.getResources().length} resource(s))`);
    this.logger.verbose(`PromptRegistry initialized (${this.scopePrompts.getPrompts().length} prompt(s))`);
    this.logger.verbose(`AgentRegistry initialized (${this.scopeAgents.getAgents().length} agent(s))`);
    this.logger.verbose(`SkillRegistry initialized (${this.scopeSkills.getSkills().length} skill(s))`);
    mark('batch2:parallel (tools+resources+prompts+agents+skills+plugins)');

    // Fail-fast: entries with 'authorities' metadata but no engine configured
    this.validateAuthoritiesConfig();

    // Fail-fast: entries with metadata only a plugin enforces (`approval`, `featureFlag`, ...) that no such plugin covers
    this.validateEnforcedMetadata();

    // Fail-fast on hooks whose before/after order each other in a cycle; warn about a target no hook matches
    checkHookOrder(hookRunsOf(this.scopeHooks), (message) => this.logger.warn(message));

    // One warning per tool whose declared outputSchema tools/list has to leave out
    for (const message of describeUnlistedOutputSchemas(this)) this.logger.warn(message);

    // One warning per bare name `publicAccess` lists that more than one app has
    warnSharedPublicAccessNames(
      this,
      (this.auth.options as { publicAccess?: PublicAccessConfig } | undefined)?.publicAccess,
    );

    await this.initGuardForDeclaredLimits();

    // ═══ BATCH 3: Cross-registry finalization (sequential) ═══

    // Register sendElicitationResult system tool if elicitation is enabled
    if (elicitationEnabled) {
      await this.registerSendElicitationResultTool(scopeRef);
    }

    // Create UI import resolver with CDN overrides if configured
    // In CLI mode, skip UI widget compilation entirely — not needed for tool calls
    let uiResolver: import('@frontmcp/uipack/resolver').ImportResolver | undefined;
    if (!this.cliMode) {
      const cdnOverrides = this.metadata.ui?.cdnOverrides;
      if (cdnOverrides && Object.keys(cdnOverrides).length > 0) {
        const { createResolverWithOverrides } = require('@frontmcp/uipack/resolver');
        uiResolver = createResolverWithOverrides(cdnOverrides);
        this.logger.verbose('Created UI resolver with CDN overrides', { overrides: Object.keys(cdnOverrides) });
      }
    }

    this.toolUIRegistry = new ToolUIRegistry(uiResolver, {
      escapeStringResults: this.metadata.ui?.escapeStringResults,
      logger: this.logger,
      serverName: this.metadata.info?.name,
    });

    // Register UI resource templates if any tools have UI configs
    // Skipped in CLI mode — UI widgets are not needed for CLI tool execution
    if (!this.cliMode) {
      await this.compileUIWidgets();
    }

    // Build the custom auth-UI registry (#469) from this scope's resolved auth
    // options (`auth.ui` / `auth.extras`) — per-scope, so each `splitByApp` app
    // gets its own. Skipped in CLI mode (no HTTP auth pages). When no custom
    // slots/extras are declared the OAuth flows fall back to the built-in pages.
    if (!this.cliMode) {
      await this.buildAuthUiRegistry();
    }

    // A plugin that registers skills at runtime (`@Plugin({ dynamicSkills: true })`) serves skills from
    // startup, before its first skill exists, so it gets the skill session manager and tool guard too.
    const dynamicSkills = pluginsRegisterDynamicSkills([...serverPlugins, ...appPlugins]);

    // Initialize skill session manager if skills are available, or a plugin registers them at runtime
    if (this.scopeSkills.hasAny() || dynamicSkills) {
      await this.startSkillSession();
    }

    // Validate all skills after everything is initialized
    if (this.scopeSkills.hasAny()) {
      try {
        const report = await this.scopeSkills.validateAllTools();
        if (report.warningCount > 0) {
          this.logger.verbose('Skill validation completed with warnings', {
            totalSkills: report.totalSkills,
            warningCount: report.warningCount,
          });
        }
      } catch (error) {
        if (error instanceof SkillValidationError) {
          this.logger.error('Skill validation failed', {
            failedSkills: error.failedSkills.map((s) => ({
              name: s.skillName,
              missingTools: s.missingTools,
            })),
          });
          throw error;
        }
        throw error;
      }
    }

    // Register skill flows and resources if any skills are available, or a plugin registers them at runtime
    await registerSkillCapabilities({
      skillRegistry: this.scopeSkills,
      flowRegistry: this.scopeFlows,
      resourceRegistry: this.scopeResources,
      providers: this.scopeProviders,
      skillsConfig: this.metadata.skillsConfig,
      logger: this.logger,
      dynamicSkills,
    });
    if (this.scopeSkills.servesSkills()) this.skillsServed = Promise.resolve();

    // Initialize jobs and workflows (issue #408).
    //
    // Auto-enable rule: if any `@App({ jobs: [...] })` (or `workflows: [...]`)
    // is declared, the jobs subsystem comes up implicitly with in-memory
    // stores so the management tools (`execute_job`, `list_jobs`, …) are
    // reachable from agents without requiring the user to flip a separate
    // `@FrontMcp({ jobs: { enabled: true } })` flag they were never told
    // about. Explicit `jobs.enabled === false` still wins (opt-out).
    const jobsConfig = this.metadata.jobs as JobsConfig | undefined;
    const metaRecord = this.metadata as unknown as Record<string, unknown>;
    const jobsList = (metaRecord['jobTypes'] as JobType[] | undefined) ?? [];
    const workflowsList = (metaRecord['workflowTypes'] as WorkflowType[] | undefined) ?? [];

    // Collect jobs/workflows from apps regardless of gate so we can detect
    // implicit enablement (and so the disabled-but-declared warning fires).
    const { items: appJobs, providers: jobProviders } = this.appEntryProviders<JobType>('jobs', normalizeJob);
    const appWorkflows: WorkflowType[] = [];
    for (const app of this.scopeApps.getApps()) {
      const appMeta = app.metadata as unknown as Record<string, unknown>;
      if (Array.isArray(appMeta['workflows'])) appWorkflows.push(...(appMeta['workflows'] as WorkflowType[]));
    }
    // The jobs and workflows an app loaded itself (an ESM app's package) count as declared ones
    for (const served of this.pendingAppJobs) {
      appJobs.push(...served.entries.jobs);
      for (const job of served.entries.jobs) {
        jobProviders.set(normalizeJob(job).provide, served.entries.providers as ProviderRegistry);
      }
      appWorkflows.push(...served.entries.workflows);
    }

    const allJobs = [...jobsList, ...appJobs];
    const allWorkflows = [...workflowsList, ...appWorkflows];
    const hasJobDeclarations = allJobs.length > 0 || allWorkflows.length > 0;
    const explicitlyDisabled = jobsConfig?.enabled === false;
    const explicitlyEnabled = jobsConfig?.enabled === true;
    const autoEnabled = !explicitlyEnabled && !explicitlyDisabled && hasJobDeclarations;
    const effectivelyEnabled = explicitlyEnabled || autoEnabled;

    if (explicitlyDisabled && hasJobDeclarations) {
      this.logger.warn(
        `Jobs are explicitly disabled but ${allJobs.length} job(s) and ${allWorkflows.length} workflow(s) were declared on @App. ` +
          `Agents will NOT be able to invoke them — remove jobs.enabled: false or drop the @App({ jobs }) declarations.`,
      );
    }

    if (effectivelyEnabled) {
      if (autoEnabled) {
        this.logger.info(
          `Jobs auto-enabled: detected ${allJobs.length} job(s) and ${allWorkflows.length} workflow(s) in @App declarations. ` +
            `Their runs are kept in jobs.store, else the top-level redis or sqlite, else in memory.`,
        );
      }

      const jobsUseTopLevelSqlite = await this.startJobs(allJobs, jobProviders, allWorkflows, resolvedTopLevelSqlite);
      this.topLevelSqliteUsed ||= jobsUseTopLevelSqlite;
      const jobRegistry = this._scopeJobs;
      const workflowRegistry = this._scopeWorkflows;
      this.validateEnforcedJobMetadata();
      if (jobRegistry && workflowRegistry && this.pendingAppJobs.length > 0) {
        const { unregistersAppJobEntries } = await import('../job/job-scope.helper.js');
        for (const served of this.pendingAppJobs) {
          served.unregister = unregistersAppJobEntries(jobRegistry, workflowRegistry, served.entries);
        }
      }
    }
    this.pendingAppJobs.length = 0;
    this.jobsDecided = true;
    this.topLevelSqlite = resolvedTopLevelSqlite;

    // A store named by a Worker binding is opened now, so a missing binding stops the start
    const idempotencyStore = this.metadata.idempotency?.store;
    if (idempotencyStore && isCloudflareStorage(idempotencyStore.type)) await this.idempotencyLedger();

    // Where used DPoP proofs are kept is chosen now, so the log says when the server's instances don't share it
    if (dpopOptionsOf(this.auth?.options)) {
      const { dpopProofClaimsOf } = await import('../auth/dpop-claims.js');
      dpopProofClaimsOf(this);
    }

    // Initialize notification service after all registries are ready
    this.notificationService = new NotificationService(this);
    await this.notificationService.initialize();
    this.logger.verbose('NotificationService initialized');

    const liveSurface = new LiveSurface(this);
    liveSurface.start();
    this.liveSurface = liveSurface;
    this.onDispose(() => liveSurface.stop());

    const materializedResources = new MaterializedResources(this);
    await materializedResources.start();
    this.onDispose(() => materializedResources.stop());

    // Install the task runner now that the notification service is available.
    // The runner needs it to deliver `notifications/tasks/status` events.
    installTaskRunner?.();

    // Register logging and completion flows, and the agent, elicitation and task flows when those are on.
    await this.scopeFlows.registryFlows([SetLevelFlow, CompleteFlow]);
    if (this.scopeAgents.listAllInstances().length > 0) {
      await this.serveAgentCalls();
    }
    if (this.metadata.elicitation?.enabled === true) {
      const { ElicitationRequestFlow, ElicitationResultFlow } = await import('../elicitation/flows/index.js');
      await this.scopeFlows.registryFlows([ElicitationRequestFlow, ElicitationResultFlow]);
    }
    if (taskModule) {
      const { TasksGetFlow, TasksResultFlow, TasksCancelFlow, TasksListFlow, TasksUpdateFlow } = taskModule;
      await this.scopeFlows.registryFlows([
        TasksGetFlow,
        TasksResultFlow,
        TasksCancelFlow,
        TasksListFlow,
        TasksUpdateFlow,
      ]);
    }

    if (this.metadata.registry) {
      const { registerMcpRegistryFlows } = await import('../mcp-registry/mcp-registry-scope.helper.js');
      await registerMcpRegistryFlows({
        flowRegistry: this.scopeFlows,
        registryOptions: this.metadata.registry,
        servesServerEndpoint: this.routeBase === '' && this.metadata.apps.length > 0,
      });
    }
    await this.registerConfiguredFlows();

    await this.auth.ready;
    await transportService?.ready;

    // Distributed: serve requests relayed by other nodes, and relay ours to session owners.
    // Wired once every flow and the notification service exist — a relayed request runs
    // through this scope's `http:request` flow.
    if (this.haManager && this.transportBus && transportService) {
      const { wireSessionRelay } = await import('../transport/relay/relay-scope.helper.js');
      const { streamLimitsOf } = await import('../transport/stream-limits.js');
      this.sessionRelayHandle = wireSessionRelay({
        nodeId: getMachineId(),
        haManager: this.haManager,
        bus: this.transportBus,
        transportService,
        notifications: this.notificationService,
        flows: { runFlow: (name, input) => this.runFlow(name, input) },
        limits: streamLimitsOf(this.metadata.transport),
        logger: this.logger,
      });
    }

    // Register first-class custom HTTP routes (issue #465). Runs after auth is
    // ready so `auth: true` routes can dispatch the `session:verify` flow. The
    // reserved-path guard uses the resolved entryPath + routeBase, so it is
    // aware of split-by-app scope bases (e.g. /mcp/billing).
    if (httpServing) {
      await httpServing.attachHttpRoutes(this, this.globalProviders, { sqlite: this.topLevelSqlite });
      httpServing.registerCustomHttpRoutes({
        routes: this.metadata.http?.routes,
        server: this.httpRouteRegistrar,
        // `session:verify` input uses a loose passthrough request shape; the
        // ServerRequest class instance satisfies it at runtime.
        verifySession: (request) =>
          this.runFlow('session:verify', {
            request: request as unknown as Record<string, unknown>,
            sessionless: isRouteRequestWithoutSession(request, this.metadata.transport),
          }),
        checkClientIp: (request, response) =>
          this.runFlow('http:ip-filter', {
            request: request as unknown as Record<string, unknown>,
            response: response as unknown as Record<string, unknown>,
          }),
        entryPath: this.entryPath,
        routeBase: this.routeBase,
        healthPaths: httpServing.servedHealthPaths(this.metadata.health),
        bodyLimit: this.metadata.http?.bodyLimit,
        logger: this.logger,
      });
    }

    await this.setUpFiles(httpServing);

    // Initialize channels if enabled (after notification service and all registries are ready)
    const channelsConfig = this.metadata.channels as ChannelsConfigOptions | undefined;
    if (channelsConfig?.enabled) {
      // Collect channel definitions from apps
      const { items: appChannels, providers: channelProviders } = this.appEntryProviders<ChannelType>(
        'channels',
        normalizeChannel,
      );

      // agent-completion and job-completion sources subscribe to this scope's completion events
      // (published by agents:call-agent and the job execution manager); webhook sources get an
      // HTTP route guarded like a custom http.route.
      const { registerChannelCapabilities } = await import('../channel/channel-scope.helper.js');
      const channelResult = await registerChannelCapabilities({
        providers: this.scopeProviders,
        owner: scopeRef,
        channelsList: appChannels,
        channelProviders,
        channelsConfig,
        eventBus: this._channelEventBus,
        notificationService: this.notificationService,
        flowRegistry: this.scopeFlows,
        toolRegistry: this.scopeTools,
        http: httpServing && {
          server: this.httpRouteRegistrar,
          checkClientIp: (request, response) =>
            this.runFlow('http:ip-filter', {
              request: request as unknown as Record<string, unknown>,
              response: response as unknown as Record<string, unknown>,
            }),
          entryPath: this.entryPath,
          routeBase: this.routeBase,
          healthPaths: httpServing.servedHealthPaths(this.metadata.health),
        },
        logger: this.logger,
      });

      this._scopeChannels = channelResult.channelRegistry;
      this._channelNotificationService = channelResult.channelNotificationService;
      this._channelEventBus = channelResult.channelEventBus;
      this._channelTeardown = channelResult.teardown;
      // `dispose()` (what `create()` returns calls it) disconnects service channels, as `shutdown()` does.
      this.onDispose(() => this.teardownChannels());
      // The tools channels contribute join after the startup checks above, so they are checked here
      this.validateAuthoritiesConfig();
      this.validateEnforcedMetadata();
      // A detached job runner runs one run: the server that started it already listens to the services
      if (!isJobWorker(this.metadata)) await channelResult.connectServices();
    }

    // Events are on once an app declares one, or with `events.enabled: true`; `events.enabled: false` keeps them off
    const { items: appEvents, providers: eventProviders } = this.appEntryProviders<EventType>('events', normalizeEvent);
    if (appEvents.length > 0 || this.metadata.events?.enabled === true) {
      const { registerEventCapabilities } = await import('../event/event-scope.helper.js');
      const eventsResult = await registerEventCapabilities({
        providers: this.scopeProviders,
        owner: scopeRef,
        eventsList: appEvents,
        eventProviders,
        eventsConfig: this.metadata.events,
        channelsEnabled: channelsConfig?.enabled,
        logger: this.logger,
      });
      this._scopeEvents = eventsResult?.eventRegistry;
    }

    // A browser opens no SQLite file, so a top-level `sqlite` kept for a server sharing the config is no mistake there
    if (this.metadata.sqlite && !this.topLevelSqliteUsed && getRuntimeContext().runtime !== 'browser') {
      this.logger.warn(
        '[FrontMcp] Top-level `sqlite` config was provided but no subsystem consumes it ' +
          '(transport persistence, tasks, elicitation and jobs were all disabled or pre-configured with a different backend). ' +
          'Sessions will use in-memory storage. Remove the `sqlite` block or enable one of the subsystems.',
      );
    }

    await this.registerWidgetRoutes(httpServing);

    // Initialize health service (after all registries and stores are ready)
    if (httpServing && this.metadata.health?.enabled !== false) {
      this._healthService = new httpServing.HealthService(this.metadata.health ?? {}, this.metadata.info);
      this._healthService.autoDiscoverProbes(this);
      this.logger.verbose(`HealthService initialized (${this._healthService.getProbeCount()} probe(s))`);
    }

    for (const message of await describeBudgetOverruns(this)) this.logger.warn(message);

    mark('batch3:finalization');
    this.logger.info(`Scope ready — ${this.formatScopeSummary()}`);
    reportStartup(
      this.scopePlugins,
      {
        toolsCount: this.scopeTools.getTools(true).length,
        resourcesCount: this.scopeResources.getResources().length,
        promptsCount: this.scopePrompts.getPrompts().length,
        durationMs: Date.now() - startedAt,
        scopeId: this.id,
      },
      this.logger,
    );
  }

  /** A direct-only scope without `auth` gets the minimal public auth; any other loads the auth of its mode. */
  private async primaryAuthFactory(): Promise<PrimaryAuthFactory> {
    if (this.directOnly && this.metadata.auth === undefined) {
      return (scope, _providers, options) => new DirectPublicAuth(scope, options as PublicAuthOptions);
    }
    const { createPrimaryAuth } = await import('../auth/primary-auth.factory.js');
    return createPrimaryAuth;
  }

  /**
   * Resolve the top-level `sqlite` config, filling in a default `path`
   * when the user provided the block without one (issue #401). Also
   * ensures the parent directory exists so better-sqlite3 doesn't fail
   * to open. Returns `undefined` if the user didn't set the block at
   * all. The returned object is a SHALLOW COPY — never mutate the
   * caller's metadata.
   */
  private async resolveTopLevelSqlite(): Promise<(SqliteOptionsInput & { path: string }) | undefined> {
    const raw = this.metadata.sqlite;
    // A browser opens no SQLite file: a store that would take this one was refused at startup
    if (!raw || getRuntimeContext().runtime === 'browser') return undefined;
    let finalPath = raw.path;
    if (!finalPath || finalPath.length === 0) {
      finalPath = resolveDefaultSqlitePath({
        appName: this.metadata.info?.name,
        cliMode: this.cliMode,
      });
      this.logger.info('[FrontMcp] No `sqlite.path` set — using default', { path: finalPath });
    }
    try {
      const { dirname } = require('path') as typeof import('path');
      await mkdir(dirname(finalPath), { recursive: true, mode: 0o700 });
    } catch (err) {
      this.logger.warn('[FrontMcp] Could not ensure sqlite parent directory exists', {
        path: finalPath,
        error: (err as Error).message,
      });
    }
    return { ...raw, path: finalPath } as SqliteOptionsInput & { path: string };
  }

  /**
   * Pre-compile UI widgets for tools with UI configs.
   * Extracted from initialize() for readability.
   */
  private async compileUIWidgets(): Promise<void> {
    const allTools = this.scopeTools.getTools(true);
    const listedTools = this.scopeTools.getTools();
    const uiTools = allTools.filter((tool) => hasUIConfig(tool.metadata));
    if (uiTools.length === 0) return;
    const toolsWithUI = uiTools.filter((tool) => widgetToolOf(this.scopeTools, tool.fullName) === tool);
    const sharesName = (tool: ToolEntry, tools: readonly ToolEntry[]): boolean =>
      tools.some((other) => other !== tool && [other.name, other.fullName].includes(tool.name));
    // A widget is kept under the name its tool is found by: its own one, or the full name where another tool has it too
    const widgetNameOf = (tool: ToolEntry): string => (sharesName(tool, allTools) ? tool.fullName : tool.name);
    const listedNameOf = (tool: ToolEntry): string =>
      listedTools.includes(tool) && !sharesName(tool, listedTools) ? tool.name : tool.fullName;
    // `metadata.name`, by which it is also read, and served from a route, where no other tool has that name
    const plainNameOf = (tool: ToolEntry): string => {
      const { name } = tool.metadata;
      const namesOf = (other: ToolEntry) => [other.name, other.fullName, other.metadata.name];
      return allTools.some((other) => other !== tool && namesOf(other).includes(name)) ? tool.fullName : name;
    };

    const [
      { describeIgnoredUiOptions, describeServingModeDefault },
      { StaticWidgetResourceTemplate },
      { describeWidgetServingProblems, widgetUrlSourceOf },
    ] = await Promise.all([
      import('../tool/ui/ui-option-warnings.js'),
      import('../tool/ui/ui-resource-template.js'),
      import('../tool/ui/widget-serving.js'),
      this.toolUIRegistry.load(),
    ]);

    for (const tool of toolsWithUI) {
      const resourceUri = tool.metadata.ui?.resourceUri;
      if (typeof resourceUri === 'string' && !resourceUri.startsWith('ui://')) {
        throw new InvalidToolUiConfigError([
          `Tool "${tool.metadata.name}": ui.resourceUri ${JSON.stringify(resourceUri)} has to begin with "ui://".`,
        ]);
      }
      this.toolUIRegistry.registerTool(
        widgetNameOf(tool),
        typeof resourceUri === 'string' ? resourceUri : undefined,
        [listedNameOf(tool), plainNameOf(tool), tool.fullName],
        tool.fullName,
        tool.metadata.availableWhen,
      );
    }
    for (const tool of uiTools) {
      this.toolUIRegistry.checkTemplate(tool.metadata.name, tool.metadata.ui?.template, tool.metadata.ui?.uiType);
      await this.toolUIRegistry.checkRenderOptions(
        tool.metadata.name,
        tool.metadata.ui as Record<string, unknown> | undefined,
      );
      for (const message of describeIgnoredUiOptions(
        tool.metadata.name,
        tool.metadata.ui as Record<string, unknown> | undefined,
      )) {
        this.logger.warn(message);
      }
    }

    // The server's and the apps' `ui.servingMode` defaults (#720): one notice each, not one per tool
    for (const message of describeServingModeDefault('`@FrontMcp({ ui })`', this.metadata.ui?.servingMode)) {
      this.logger.warn(message);
    }
    for (const app of this.apps.getApps()) {
      const appMode = (app.metadata as { ui?: { servingMode?: WidgetServingMode } }).ui?.servingMode;
      for (const message of describeServingModeDefault(`App "${app.id}" \`@App({ ui })\``, appMode)) {
        this.logger.warn(message);
      }
    }

    // Register static widget template for OpenAI discovery (ui://widget/{toolName}.html)
    this.scopeResources.registerDynamicResource(StaticWidgetResourceTemplate);
    this.logger.verbose(`Registered UI resource template for ${toolsWithUI.length} tool(s) with UI configs`);

    // Each tool's serving mode: its own `ui.servingMode`, else its app's or the server's default
    const servingModes = new Map(uiTools.map((t) => [t, toolServingMode(t, this)] as const));

    const servingProblems = uiTools.flatMap((t) =>
      describeWidgetServingProblems(
        t.metadata.name,
        (t.metadata.ui ?? {}) as Record<string, unknown>,
        servingModes.get(t) ?? 'auto',
      ),
    );
    if (servingProblems.length > 0) throw new InvalidToolUiConfigError(servingProblems);

    // A 'custom-url' page is not rendered here, so its resource `_meta` (csp, border, domain) is recorded now
    for (const tool of toolsWithUI) {
      const uiConfig = (tool.metadata.ui ?? {}) as Record<string, unknown>;
      const source = widgetUrlSourceOf(plainNameOf(tool), uiConfig, servingModes.get(tool) ?? 'auto');
      if (!source) continue;
      this.toolUIRegistry.registerWidgetUrl(widgetNameOf(tool), source);
      if (source.servingMode === 'custom-url')
        this.toolUIRegistry.updateResourceMetaFromConfig(widgetNameOf(tool), uiConfig);
    }

    // Pre-compile the page of widgets served from `ui://` ('static') or from the server's route ('direct-url')
    const staticModeTools = toolsWithUI.filter((t) => {
      const mode = servingModes.get(t);
      return t.metadata.ui && (mode === 'static' || mode === 'direct-url') && t.metadata.ui.template;
    });

    if (staticModeTools.length > 0) {
      let staticCompiledCount = 0;
      await Promise.all(
        staticModeTools.map(async (tool) => {
          const uiConfig = tool.metadata.ui;
          if (!uiConfig?.template) {
            this.logger.warn(
              `Skipping static widget pre-compile for tool "${tool.metadata.name}" due to missing ui.template`,
            );
            return;
          }
          try {
            await this.toolUIRegistry.compileStaticWidgetAsync({
              toolName: widgetNameOf(tool),
              template: uiConfig.template,
              uiConfig,
            });
            staticCompiledCount++;
            this.logger.verbose(`Compiled static widget for tool: ${tool.metadata.name}`);
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            this.logger.error(`Failed to compile static widget for tool "${tool.metadata.name}": ${errorMessage}`);
          }
        }),
      );
      this.logger.info(
        `Pre-compiled ${staticCompiledCount}/${staticModeTools.length} static widget(s) for static mode tools`,
      );
    }

    // The page of a tool whose widget is rendered for each call shows the page the call's result brings
    const inlineTools = toolsWithUI.filter((t) => {
      const mode = servingModes.get(t);
      return t.metadata.ui && mode === 'inline' && t.metadata.ui.template;
    });

    await Promise.all(
      inlineTools.map(async (tool) => {
        const name = widgetNameOf(tool);
        try {
          await this.toolUIRegistry.compileCallPageShell(name, { ...tool.metadata.ui });
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          this.logger.error(`Failed to build the widget page of tool "${name}": ${errorMessage}`);
        }
      }),
    );
  }

  /**
   * Serve each `'direct-url'` widget's page on its route, once every other route of the scope is
   * known, so a path that collides with one refuses startup. A scope without HTTP has no route to
   * serve them from.
   */
  private async registerWidgetRoutes(httpServing: typeof import('./http-scope.helper.js') | undefined): Promise<void> {
    const widgets = this.toolUIRegistry?.widgetRoutes() ?? [];
    if (widgets.length === 0) return;
    if (!httpServing) {
      for (const { toolName, path } of widgets) {
        this.logger.warn(
          `Tool "${toolName}": \`ui.servingMode: 'direct-url'\` serves the widget on GET ${path}, and this in-process ` +
            'server serves no HTTP, so hosts cannot load it.',
        );
      }
      return;
    }
    const { registerWidgetRoutes } = await import('../tool/ui/widget-routes.js');
    await registerWidgetRoutes({
      widgets,
      registry: this.toolUIRegistry,
      isToolOn: toolSwitchForRoutes(this, this.toolUIRegistry),
      server: this.httpRouteRegistrar,
      checkClientIp: (request, response) =>
        this.runFlow('http:ip-filter', {
          request: request as unknown as Record<string, unknown>,
          response: response as unknown as Record<string, unknown>,
        }),
      entryPath: this.entryPath,
      routeBase: this.routeBase,
      healthPaths: httpServing.servedHealthPaths(this.metadata.health),
      takenRoutes: [
        ...this.registeredHttpRoutes.map((route) => ({ ...route, owner: 'a route of the server' })),
        ...(this.httpRouteTable?.routes ?? []).map((route) => ({ ...route, owner: 'an @HttpRoute' })),
      ],
      flowFor: (request) => this.findHttpFlowName(request),
      logger: this.logger,
    });
  }

  /**
   * Build the custom auth-UI registry (#469) PER SCOPE from this scope's resolved
   * auth options (`auth.ui` / `auth.extras`). The parent multi-app scope reads
   * the top-level `@FrontMcp({ auth })`, and each `splitByApp` scope reads its own
   * `@App({ auth })` (resolved into `this.metadata.auth` by `normalizeAppScope`),
   * so a split app gets ITS OWN auth UI.
   *
   * No-op (leaves {@link authUiRegistry} undefined) when neither is declared, so
   * the OAuth flows serve the built-in HTML pages exactly as before. When custom
   * slots ARE declared, their SSR + hydration bundles are pre-built at startup
   * (mirroring `compileUIWidgets`); build failures are logged + cached, never
   * thrown, so a broken component degrades to the built-in page.
   */
  private async buildAuthUiRegistry(): Promise<void> {
    // `auth.ui` / `auth.extras` exist only on local/remote auth modes; read them
    // defensively so public/transparent (and absent auth) are a clean no-op.
    const auth = this.metadata.auth as
      { ui?: import('@frontmcp/auth').AuthUiMap; extras?: import('@frontmcp/auth').AuthExtrasMap } | undefined;
    const authUi = auth?.ui;
    const authExtras = auth?.extras;
    const uiSlotCount = authUi ? Object.keys(authUi).length : 0;
    const extraCount = authExtras ? Object.keys(authExtras).length : 0;
    if (uiSlotCount === 0 && extraCount === 0) return;

    // Anchor `auth.ui[slot]` relative paths to the config file that declared this
    // scope's auth (the `@FrontMcp`/`@App` source dir captured at decoration
    // time). Fall back to process.cwd() with a warning when capture failed.
    let sourceDir = this.metadata.__sourceDir;
    if (!sourceDir) {
      sourceDir = process.cwd();
      if (uiSlotCount > 0) {
        this.logger.warn(
          `auth.ui paths will resolve against process.cwd() ("${sourceDir}") — the declaring ` +
            `@FrontMcp/@App source directory could not be captured. Use absolute paths if this is wrong.`,
        );
      }
    }

    const { AuthUiRegistry } = await import('../auth/auth-ui/index.js');
    const registry = new AuthUiRegistry(this.logger);
    registry.registerAuthUiMap(authUi, sourceDir);
    registry.registerAuthExtrasMap(authExtras);
    // In dev / offline, map @frontmcp/ui/auth (not on esm.sh in a monorepo) to a
    // served URL via the same cdnOverrides used for tool widgets.
    const cdnOverrides = this.metadata.ui?.cdnOverrides;
    if (cdnOverrides && Object.keys(cdnOverrides).length > 0) {
      registry.setResolverOverrides(cdnOverrides);
    }
    // warmup() is a best-effort preflight that caches per-slot errors; guard it
    // anyway so a broken custom page can never take scope init (and the server)
    // down — the OAuth flows then serve the built-in pages for broken slots.
    try {
      await registry.warmup();
    } catch (error) {
      this.logger.warn(
        'Auth-UI registry warmup encountered errors — affected custom pages will fall back to built-in',
        { error: error instanceof Error ? error.message : String(error) },
      );
    }
    this.authUiRegistry = registry;
    this.logger.verbose(`Auth-UI registry initialized (${uiSlotCount} slot file(s), ${extraCount} extra(s))`);
  }

  private formatScopeSummary(): string {
    const entries: string[] = [];
    const add = (count: number, label: string) => {
      if (count > 0) entries.push(`${count} ${label}${count !== 1 ? 's' : ''}`);
    };
    add(this.scopeApps.getApps().length, 'app');
    add(this.scopeTools.getTools(true).length, 'tool');
    add(this.scopeResources.getResources().length, 'resource');
    add(this.scopePrompts.getPrompts().length, 'prompt');
    add(this.scopeAgents.getAgents().length, 'agent');
    add(this.scopeSkills.getSkills().length, 'skill');
    if (this._scopeJobs) add(this._scopeJobs.getJobs().length, 'job');
    if (this._scopeWorkflows) add(this._scopeWorkflows.getWorkflows().length, 'workflow');
    if (this._scopeChannels) add(this._scopeChannels.size, 'channel');
    if (this._scopeEvents) add(this._scopeEvents.getEvents().length, 'event');
    return entries.length > 0 ? entries.join(', ') : 'empty';
  }

  /**
   * The tokens each scope provides for itself (see `defaultScopeProviders`), which a server provider shared by every
   * scope can't inject. `FrontMcpLogger` is left out: the server has its own.
   */
  static get ownTokens(): Token[] {
    return [
      ScopeEntry,
      Scope,
      FrontMcpContextStorage,
      OffloadService,
      CREDENTIAL_CHANGES,
      EventPublisher,
      EVENT_PUBLISHER,
    ];
  }

  /** Every token a scope provides itself, which a server provider of the same token can't replace (#403). */
  static get frameworkTokens(): Token[] {
    return [...Scope.ownTokens, FrontMcpLogger];
  }

  private get defaultScopeProviders() {
    return [
      {
        scope: ProviderScope.GLOBAL,
        name: 'ScopeEntry',
        provide: ScopeEntry,
        useValue: this,
      },
      {
        scope: ProviderScope.GLOBAL,
        name: 'Scope',
        provide: Scope,
        useValue: this,
      },
      {
        scope: ProviderScope.GLOBAL,
        name: 'FrontMcpLogger',
        provide: FrontMcpLogger,
        useValue: this.logger,
      },
      // FrontMcpContextStorage is GLOBAL because it manages the AsyncLocalStorage,
      // not the per-request data. Access the actual FrontMcpContext via FRONTMCP_CONTEXT token.
      {
        scope: ProviderScope.GLOBAL,
        name: 'FrontMcpContextStorage',
        provide: FrontMcpContextStorage,
        useValue: new FrontMcpContextStorage().configure(this.metadata.fetch, {
          ...proxyTrustOf(this.metadata.throttle),
          forwardsHeader: createHeaderForwarder(this.metadata.http?.forwardHeaders),
        }),
      },
      // FrontMcpContextProvider is a factory that retrieves from AsyncLocalStorage
      FrontMcpContextProvider,
      {
        scope: ProviderScope.GLOBAL,
        name: 'OffloadService',
        provide: OffloadService,
        useValue: new OffloadService(this.metadata.offload, this.logger),
      },
      // Built before the apps, so a plugin can listen; loaded only on a server with authProvidersVault
      ...(this.metadata.authProvidersVault
        ? [
            {
              scope: ProviderScope.GLOBAL,
              name: 'CredentialChanges',
              provide: CREDENTIAL_CHANGES,
              inject: () => [] as const,
              useFactory: async () => {
                const changes = new (await import('../auth/vault/credential-changes.js')).CredentialChanges(
                  this.logger,
                );
                const vaultOptions = this.metadata.authProvidersVault;
                if (vaultOptions?.audit) {
                  const { auditCredentialEvents } = await import('../auth/vault/credential-audit.js');
                  auditCredentialEvents(changes, this.logger, vaultOptions);
                }
                return changes;
              },
            },
          ]
        : []),
      // Providers, duties and workers are built before events are registered: they take this publisher
      ...eventPublisherProviders(this),
    ];
  }

  get auth(): FrontMcpAuth {
    return this.scopeAuth.getPrimary();
  }

  override get signInIssuer(): string | undefined {
    this.signIn ??= {
      issuer: signInIssuerOf(this.globalProviders.get(FrontMcpConfig), layoutScopeOf(this), this.auth.issuer),
    };
    return this.signIn.issuer;
  }

  get hooks(): HookRegistry {
    return this.scopeHooks;
  }

  get authProviders(): AuthRegistry {
    return this.scopeAuth;
  }

  get providers() {
    return this.scopeProviders;
  }

  get apps(): AppRegistry {
    return this.scopeApps;
  }

  get tools(): ToolRegistry {
    return this.scopeTools;
  }

  get toolUI(): ToolUIRegistry {
    return this.toolUIRegistry;
  }

  get authUi(): AuthUiRegistry | undefined {
    return this.authUiRegistry;
  }

  get resources(): ResourceRegistry {
    return this.scopeResources;
  }

  get prompts(): PromptRegistry {
    return this.scopePrompts;
  }

  get agents(): AgentRegistry {
    return this.scopeAgents;
  }

  get skills(): SkillRegistry {
    return this.scopeSkills;
  }

  get jobs(): JobRegistry | undefined {
    return this._scopeJobs;
  }

  get workflows(): WorkflowRegistry | undefined {
    return this._scopeWorkflows;
  }

  get channels(): ChannelRegistry | undefined {
    return this._scopeChannels;
  }

  get channelNotifications(): ChannelNotificationService | undefined {
    return this._channelNotificationService;
  }

  /** The scope's event registry; undefined while events are off. */
  get events(): EventRegistry | undefined {
    return this._scopeEvents;
  }

  get channelEventBus(): ChannelEventBus | undefined {
    return this._channelEventBus ?? this._workflowEvents?.bus;
  }

  /**
   * Start the job system with these jobs and workflows: its stores, registries, execution manager and management
   * tools. Answers whether its store is the top-level SQLite.
   */
  private async startJobs(
    jobs: JobType[],
    jobProviders: Map<Token, ProviderRegistry>,
    workflows: WorkflowType[],
    topLevelSqlite: (SqliteOptionsInput & { path: string }) | undefined,
  ): Promise<boolean> {
    const jobsConfig = this.metadata.jobs as JobsConfig | undefined;
    const scopeRef: EntryOwnerRef = { kind: 'scope', id: this.id, ref: Scope };
    const notifyFn = async (data: Record<string, unknown>) => {
      if (this.notificationService) {
        this.logger.debug('Job notification', data);
      }
    };

    const { registerJobCapabilities, resolveJobsStore, jobsServerStore } = await import('../job/job-scope.helper.js');
    const jobsServer = jobsServerStore(jobsConfig?.store, this.metadata);
    refuseServerStoresInBrowser({ jobs: jobsServer });
    this.jobsInMemory = jobsServer === undefined;
    const jobsStore = resolveJobsStore(jobsConfig?.store, {
      redis: this.metadata.redis,
      sqlite: topLevelSqlite,
    });
    const effectiveConfig: JobsConfig = { ...(jobsConfig ?? {}), enabled: true, store: jobsStore };
    const result = await registerJobCapabilities({
      providers: this.scopeProviders,
      flowRegistry: this.scopeFlows,
      owner: scopeRef,
      jobsList: jobs,
      jobProviders,
      workflowsList: workflows,
      jobsConfig: effectiveConfig,
      logger: this.logger,
      notifyFn,
      entryServer: isEntryServer(this.metadata),
      jobWorker: isJobWorker(this.metadata),
      backgroundRunHost: backgroundRunHostOf(this.metadata),
    });

    this._scopeJobs = result.jobRegistry as JobRegistry;
    this._scopeWorkflows = result.workflowRegistry as WorkflowRegistry;
    this._jobExecutionManager = result.executionManager;
    this._jobStateStore = result.stateStore;
    this._jobDefinitionStore = result.definitionStore;
    this._workflowEvents = result.workflowEvents;
    this._channelEventBus ??= result.workflowEvents?.bus;

    // Register job/workflow management tools
    for (const toolCls of result.managementTools) {
      try {
        const toolRecord = normalizeTool(toolCls);
        const toolInstance = new ToolInstance(toolRecord, this.scopeProviders, {
          kind: 'scope',
          id: '_jobs',
          ref: toolCls,
        });
        this.scopeTools.registerToolInstance(toolInstance);
      } catch (error) {
        this.logger.warn(
          `Failed to register job management tool: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    this.logger.info(
      `Jobs system initialized: ${this._scopeJobs.getJobs().length} jobs, ${this._scopeWorkflows.getWorkflows().length} workflows`,
    );
    return Boolean(topLevelSqlite) && jobsStore?.sqlite === topLevelSqlite;
  }

  override async serveAppJobs(entries: AppJobEntries): Promise<() => void> {
    const served: ServedAppJobs = { entries };
    const withdraw = () => {
      const pending = this.pendingAppJobs.indexOf(served);
      if (pending !== -1) this.pendingAppJobs.splice(pending, 1);
      served.unregister?.();
      served.unregister = undefined;
    };
    if (!this.jobsDecided) {
      this.pendingAppJobs.push(served);
      return withdraw;
    }
    if (this.metadata.jobs?.enabled === false) {
      this.logger.warn(
        `Jobs are explicitly disabled, so the ${entries.jobs.length} job(s) and ${entries.workflows.length} ` +
          'workflow(s) an app loaded are not served. Remove jobs.enabled: false to serve them.',
      );
      return withdraw;
    }
    this.lateJobsStart ??= this._scopeJobs
      ? Promise.resolve()
      : keptUntilFailure(
          this.startJobs([], new Map(), [], this.topLevelSqlite).then(() => undefined),
          () => (this.lateJobsStart = undefined),
        );
    await this.lateJobsStart;
    const jobRegistry = this._scopeJobs;
    const workflowRegistry = this._scopeWorkflows;
    if (!jobRegistry || !workflowRegistry) throw new InternalMcpError('The job system did not start');
    const { registerAppJobEntries } = await import('../job/job-scope.helper.js');
    served.unregister = await registerAppJobEntries({
      jobRegistry,
      workflowRegistry,
      jobs: entries.jobs,
      workflows: entries.workflows,
      providers: entries.providers as ProviderRegistry,
      runner: this.metadata.jobs?.runner,
    });
    try {
      this.validateEnforcedJobMetadata();
    } catch (error) {
      withdraw();
      throw error;
    }
    return withdraw;
  }

  override serveLateEntries(kinds: readonly LateEntryKind[]): Promise<void> {
    return Promise.all(
      kinds.map((kind) => (kind === 'agents' ? this.serveAgentCalls() : this.serveSkillsAddedLater())),
    ).then(() => undefined);
  }

  /** Register the `agents:call-agent` flow an agent's tool runs through, once. */
  private serveAgentCalls(): Promise<void> {
    this.agentCallsServed ??= keptUntilFailure(
      import('../agent/flows/index.js').then(({ CallAgentFlow }) => this.scopeFlows.registryFlows([CallAgentFlow])),
      () => (this.agentCallsServed = undefined),
    );
    return this.agentCallsServed;
  }

  /** Serve skills to a scope that served none at startup: the skill session guard, the skill methods and resources. */
  private serveSkillsAddedLater(): Promise<void> {
    this.skillsServed ??= keptUntilFailure(
      (async () => {
        if (!this._skillSession) await this.startSkillSession();
        await serveSkillMethods({
          skillRegistry: this.scopeSkills,
          flowRegistry: this.scopeFlows,
          resourceRegistry: this.scopeResources,
          providers: this.scopeProviders,
          skillsConfig: this.metadata.skillsConfig,
          logger: this.logger,
        });
      })(),
      () => (this.skillsServed = undefined),
    );
    return this.skillsServed;
  }

  /** Start the skill session manager, and the hook that guards tool calls by the active skill's allowlist. */
  private async startSkillSession(): Promise<void> {
    const [skillSession, { createSkillToolGuardHook }] = await Promise.all([
      import('../skill/session/index.js'),
      import('../skill/hooks/index.js'),
    ]);
    const store = new skillSession.StoredSkillSessionStore(() => this.transportService, this.logger);

    this._skillSession = new skillSession.SkillSessionManager(
      {
        defaultPolicyMode: 'permissive',
      },
      this.logger,
      store,
    );
    this.onDispose(() => this._skillSession?.close());

    // Register skill tool authorization guard hook
    const GuardHookClass = createSkillToolGuardHook(this._skillSession, {
      logger: this.logger,
      trackToolCalls: true,
      verifiedSessionId: () => this.verifiedRequestSessionId(),
    });
    const guardHookInstance = new GuardHookClass();
    const hookRecords = normalizeHooksFromCls(guardHookInstance);
    if (hookRecords.length > 0) {
      await this.scopeHooks.registerHooks(false, ...hookRecords);
      this.logger.verbose('Skill tool authorization guard hook registered');
    }

    this.logger.verbose('Skill session manager initialized');
  }

  /** The MCP session the server verified for the request being served, if any. */
  private verifiedRequestSessionId(): string | undefined {
    try {
      return this.scopeProviders.get(FrontMcpContextStorage).getStore()?.verifiedSessionId;
    } catch {
      return undefined;
    }
  }

  /**
   * Get the skill session manager for tool authorization enforcement.
   * Returns undefined if skill sessions are not enabled.
   *
   * Skill sessions provide:
   * - Tool allowlists: Only tools declared in the active skill can be called
   * - Policy modes: strict (block), approval (prompt), or permissive (warn)
   * - Rate limiting: Optional per-session tool call limits
   *
   * Enable via @FrontMcp metadata: `skills: { sessions: { enabled: true, defaultPolicyMode: 'strict' } }`
   */
  get skillSession(): SkillSessionManager | undefined {
    return this._skillSession;
  }

  get plugins(): PluginRegistry | undefined {
    return this.scopePlugins;
  }

  get notifications(): NotificationService {
    return this.notificationService;
  }

  get surface(): LiveSurface | undefined {
    return this.liveSurface;
  }

  /**
   * Get the elicitation store for distributed elicitation support.
   *
   * Lazily initializes the store using the elicitation store factory:
   * - Redis: Uses RedisElicitationStore for distributed deployments
   * - In-memory: Uses InMemoryElicitationStore for single-node/dev
   * - Edge runtime without Redis: In-memory, for the session whose Durable Object runs the scope
   *
   * @see createElicitationStore for factory implementation details
   */
  get elicitationStore(): ElicitationStore | undefined {
    return this._elicitationStore;
  }

  /**
   * The store of `idempotent` tools' results, closed with the scope: D1 and a Durable Object are opened at the start,
   * any other on the first call that needs it. A failed open is tried again on the next call.
   */
  idempotencyLedger(): Promise<IdempotencyLedger> {
    this.idempotencyLedgerPromise ??= (async () => {
      const { openIdempotencyLedger } = await import('../tool/idempotency/idempotency-store.js');
      const { ledger, close } = await openIdempotencyLedger({
        serverName: this.metadata.info.name,
        idempotency: this.metadata.idempotency,
        redis: this.metadata.redis,
        sqlite: this.idempotencySqlite,
      });
      this.onDispose(close);
      return ledger;
    })().catch((error: unknown) => {
      this.idempotencyLedgerPromise = undefined;
      throw error;
    });
    return this.idempotencyLedgerPromise;
  }

  get persistentQuestions(): PersistentQuestions | undefined {
    return this._persistentQuestions;
  }

  /** The MCP files extension (`@FrontMcp({ files })`); undefined when it is off. */
  get files(): FileTransfers | undefined {
    return this._files;
  }

  /** Turns on the files extension when `files` is set, after checking the input schemas of the tools that take files. */
  private async setUpFiles(
    httpServing: Pick<typeof import('./http-scope.helper'), 'registerCustomHttpRoutes'> | undefined,
  ) {
    const options = this.metadata.files;
    if (!options) return;
    const { checkFileArguments, setUpFileTransfers } = await import('../files/files-scope.helper.js');
    checkFileArguments(this.scopeTools.getTools(true), this.logger);
    this._files = setUpFileTransfers({
      scope: this,
      options,
      runtime: getRuntimeContext().runtime === 'browser' ? 'browser' : 'server',
      entryPath: this.entryPath,
      routeBase: this.routeBase,
      registerRoutes:
        httpServing &&
        ((routes, bodyLimit) =>
          httpServing.registerCustomHttpRoutes({
            routes,
            server: this.httpRouteRegistrar,
            verifySession: async () => undefined,
            checkClientIp: (request, response) =>
              this.runFlow('http:ip-filter', {
                request: request as unknown as Record<string, unknown>,
                response: response as unknown as Record<string, unknown>,
              }),
            entryPath: this.entryPath,
            routeBase: this.routeBase,
            bodyLimit,
            logger: this.logger,
          })),
    });
    const files = this._files;
    this.onDispose(() => files.dispose());
  }

  /**
   * Background-tasks record store (MCP 2025-11-25).
   * Returns `undefined` if tasks are not enabled for this scope.
   */
  get taskStore(): TaskStore | undefined {
    return this._taskStore;
  }

  /**
   * Per-process task registry (AbortControllers + capability projection).
   * Returns `undefined` if tasks are not enabled for this scope.
   */
  get tasks(): TaskRegistry | undefined {
    return this._taskRegistry;
  }

  /**
   * Get the EventStore for SSE resumability support.
   *
   * Returns undefined if EventStore is not enabled.
   * When enabled, clients can reconnect and resume missed SSE messages
   * using the Last-Event-ID header per the MCP protocol.
   *
   * Enable via @FrontMcp metadata:
   * ```typescript
   * transport: {
   *   eventStore: {
   *     enabled: true,
   *     provider: 'memory',  // or 'redis'
   *   }
   * }
   * ```
   */
  get eventStore(): EventStore | undefined {
    return this._eventStore;
  }

  /**
   * Guard manager for rate limiting, concurrency control, IP filtering, and timeout.
   * Returns undefined when `throttle.enabled` is not set and no tool or agent declares
   * its own `rateLimit` or `concurrency`, or when `throttle.enabled` is `false`.
   */
  get rateLimitManager(): GuardManager | undefined {
    return this._rateLimitManager;
  }

  get publicAccessGuard(): GuardManager | undefined {
    return this._rateLimitManager ?? this._publicAccessGuard;
  }

  /** The state this scope keeps in memory, lost on restart and not shared between instances. */
  async inMemoryState(): Promise<InMemoryStore[]> {
    const guardStorage = this.publicAccessGuard?.config.storage;
    const tokenStorage = this.auth.tokenStorageAdapter;
    const vault = this.metadata.authProvidersVault;
    const vaultEnabled = vault?.enabled ?? (vault?.providers?.length ?? 0) > 0;
    const vaultStorage = vault?.storage as { type?: string } | 'memory' | undefined;
    const { inMemoryStoresOf, servesSessions } = await import('./memory-state.js');
    return inMemoryStoresOf({
      sessions:
        this.transportService !== undefined &&
        this.transportService.getBackendKind() === undefined &&
        servesSessions(expandProtocolConfig(this.metadata.transport?.protocol)),
      signIns: isOrchestratedMode(this.auth.options) && tokenStorage === undefined,
      rateLimits: this.publicAccessGuard !== undefined && (!guardStorage || guardStorage.type === 'memory'),
      tasks: this._taskStore !== undefined && this.taskBackendType === 'memory',
      elicitation: this._elicitationStore !== undefined && this.elicitationBackendType === 'memory' && !this.cliMode,
      eventStore: this._eventStore !== undefined && this.eventStoreInMemory,
      eventSubscriptions:
        this.events?.subscriptions?.isDurable === false &&
        this.events.getServedEvents().some(({ delivery }) => delivery.includes('webhook')),
      jobs: this._jobStateStore !== undefined && this.jobsInMemory,
      credentials:
        vaultEnabled &&
        (vaultStorage === 'memory' ||
          (typeof vaultStorage === 'object' && vaultStorage.type === 'memory') ||
          (vaultStorage === undefined && (tokenStorage === undefined || vault?.useSharedStorage === false))),
      plugins: pluginStoresInMemory(this.metadata),
    });
  }

  /** The HTTP routes this scope registered (`http.routes`, channel webhooks), guards included. */
  get httpRoutes(): readonly RegisteredHttpRoute[] {
    return this.registeredHttpRoutes;
  }

  /**
   * Health service for liveness and readiness probes.
   * Returns undefined if health endpoints are disabled.
   */
  get healthService(): HealthService | undefined {
    return this._healthService;
  }

  /**
   * Authorities engine for evaluating RBAC/ABAC/ReBAC policies.
   * Returns undefined when `@FrontMcp({ authorities })` is not set.
   * Used by flow `checkEntryAuthorities` stages.
   */
  get authoritiesEngine(): import('@frontmcp/auth').AuthoritiesEngine | undefined {
    return this._authoritiesEngine;
  }

  /**
   * Authorities context builder for creating evaluation contexts from AuthInfo.
   * Returns undefined when `@FrontMcp({ authorities })` is not set.
   */
  get authoritiesContextBuilder(): import('@frontmcp/auth').AuthoritiesContextBuilder | undefined {
    return this._authoritiesContextBuilder;
  }

  /**
   * Scope mapping for converting authority denials to OAuth scope challenges.
   * Returns undefined if no scopeMapping is configured.
   */
  get authoritiesScopeMapping(): import('@frontmcp/auth').AuthoritiesScopeMapping | undefined {
    return this._authoritiesScopeMapping;
  }

  /**
   * Collect the OAuth scopes entries declare on their `authProviders`. The PRM
   * endpoint advertises them in `scopes_supported` (RFC 9728) next to the scopes
   * the auth mode grants (`resourceScopesFor`), not a fixed OIDC list (#629).
   */
  getAllSupportedScopes(): string[] {
    const scopes = new Set<string>();

    // Helper to extract scopes from any entry's authProviders metadata
    const collectScopes = (metadata: unknown) => {
      const authProviders = (metadata as Record<string, unknown>)?.['authProviders'];
      if (!Array.isArray(authProviders)) return;
      for (const ap of authProviders) {
        if (typeof ap === 'object' && ap !== null && 'scopes' in ap) {
          const apScopes = (ap as Record<string, unknown>)['scopes'];
          if (Array.isArray(apScopes)) {
            apScopes.forEach((s) => {
              if (typeof s === 'string') scopes.add(s);
            });
          }
        }
      }
    };

    // Collect from all entry types that can declare authProviders
    for (const tool of this.scopeTools.getTools(true)) {
      collectScopes(tool.metadata);
    }
    for (const resource of this.scopeResources.getResources()) {
      collectScopes(resource.metadata);
    }
    for (const prompt of this.scopePrompts.getPrompts()) {
      collectScopes(prompt.metadata);
    }
    for (const agent of this.scopeAgents.getAgents()) {
      collectScopes((agent as unknown as Record<string, unknown>)['metadata']);
    }

    return [...scopes].sort();
  }

  /**
   * Initialize authorities engine from @FrontMcp({ authorities: { ... } }) config.
   * Built-in integration — no plugin required.
   * @internal
   */
  private async initAuthoritiesFromConfig(): Promise<void> {
    const config = (this.metadata as unknown as Record<string, unknown>)['authorities'] as
      Record<string, unknown> | undefined;
    if (!config) return;

    try {
      const { authoritiesFromConfig } = await import('../front-mcp/authorities-engine.js');
      const optionsFor = (claims: Readonly<Record<string, unknown>>) => {
        const auth = this.auth as Partial<LocalPrimaryAuth> & Pick<typeof this.auth, 'options'>;
        return auth.tenantOptionsOf?.(claims) ?? auth.options;
      };
      const authorities = authoritiesFromConfig(config, optionsFor, this.logger);
      this._authoritiesEngine = authorities.engine;
      this._authoritiesContextBuilder = authorities.contextBuilder;
      this._authoritiesScopeMapping = authorities.scopeMapping;

      this.logger.verbose('Scope: authorities engine initialized from config');
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Scope: authorities init failed — ${msg}`);
    }
  }

  /**
   * The entries the apps declare under `key` (`jobs`, `channels`, `events`), and the provider registry of the
   * app that declares each one, by its token. They are served by one scope-level registry, and each
   * runs with its app's providers, as the app's tools do.
   */
  /** `@FrontMcp({ flows })`, then each app's `@App({ flows })`, owned by that app. */
  private async registerConfiguredFlows(): Promise<void> {
    if (this.metadata.flows?.length) await this.scopeFlows.registryFlows(this.metadata.flows);
    for (const app of this.scopeApps.getApps()) {
      const flows = (app.metadata as { flows?: FlowType[] }).flows;
      if (flows?.length) await this.scopeFlows.registryFlows(flows, app.id);
    }
  }

  private appEntryProviders<T>(
    key: 'jobs' | 'channels' | 'events',
    normalize: (item: T) => { provide: Token },
  ): { items: T[]; providers: Map<Token, ProviderRegistry> } {
    const items: T[] = [];
    const providers = new Map<Token, ProviderRegistry>();
    for (const app of this.scopeApps.getApps()) {
      const declared = (app.metadata as unknown as Record<string, unknown>)[key];
      if (!Array.isArray(declared)) continue;
      for (const item of declared as T[]) {
        items.push(item);
        providers.set(normalize(item).provide, app.providers as ProviderRegistry);
      }
    }
    return { items, providers };
  }

  /** Whether the server was told that state in memory is fine: `storage: { memory: 'acknowledged' }`. */
  private get acceptsMemory(): boolean {
    return this.metadata.storage?.memory === 'acknowledged';
  }

  /** The storage a guard opens. Accepted memory is named, as a guard warns when it gets no storage. */
  private guardStorage(storage: GuardConfig['storage']): GuardConfig['storage'] {
    const opened = guardStorageInBrowser(storage, this.logger);
    return opened ?? (this.acceptsMemory ? { type: 'memory' } : undefined);
  }

  /**
   * Tools and agents that declare their own `rateLimit` or `concurrency` are guarded even
   * without `throttle.enabled`, unless `throttle.enabled` is explicitly `false`. That includes the
   * tools declared inside an agent and its nested agents, at any depth.
   */
  private async initGuardForDeclaredLimits(lateTools: readonly ToolEntry[] = []): Promise<void> {
    const throttleConfig = this.metadata.throttle;
    if (this._rateLimitManager || !this.holdsLimits) return;
    if (throttleConfig?.enabled === false) {
      await this.initPublicAccessGuard(throttleConfig.storage);
      return;
    }

    const guardedEntries = [...this.scopeTools.getTools(true), ...lateTools, ...this.scopeAgents.getAgents(true)];
    const declaresLimits =
      guardedEntries.some((entry) => entry.metadata.rateLimit || entry.metadata.concurrency) ||
      // `publicAccess.rateLimit` counts anonymous calls per IP
      !!(this.auth.options as { publicAccess?: unknown } | undefined)?.publicAccess ||
      // The tools and nested agents an agent runs in its private scope, which uses this manager too
      this.scopeAgents.listAllInstances().some((agent) => agent.declaresScopedLimits());
    if (!declaresLimits) return;

    this._rateLimitManager = await createGuardManager({
      config: {
        ...throttleConfig,
        enabled: true,
        keyPrefix: this.guardKeyPrefix,
        storage: this.guardStorage(throttleConfig?.storage),
      },
      logger: this.logger,
    });
  }

  /** The part of a store key that names this server. */
  private get serverPart(): string {
    return serverKeyPart(this.metadata.info.name);
  }

  /** What the keys of the server's limits start with: `throttle.keyPrefix`, else a prefix that names the server. */
  private get guardKeyPrefix(): string {
    return this.metadata.throttle?.keyPrefix ?? `mcp:guard:${this.serverPart}:`;
  }

  /**
   * `throttle.enabled: false` turns off the server's limits, not the documented `publicAccess.rateLimit`:
   * that gets a guard of its own, on `throttle.storage`, that counts nothing else.
   */
  private async initPublicAccessGuard(storage: GuardConfig['storage']): Promise<void> {
    const publicAccess = (this.auth.options as { publicAccess?: { rateLimit?: number } } | undefined)?.publicAccess;
    if (!publicAccess?.rateLimit || this._publicAccessGuard) return;
    this._publicAccessGuard = await createGuardManager({
      config: { enabled: true, keyPrefix: this.guardKeyPrefix, storage: this.guardStorage(storage) },
      logger: this.logger,
    });
  }

  /**
   * Every entry that declares `authorities`, labelled for startup errors: tools, resources and
   * resource templates, prompts, agents and the entries of each agent's private scope, and skills,
   * hidden ones included.
   * @internal
   */
  private collectEntriesWithAuthorities(): EntryAuthorities[] {
    return entriesWithAuthorities({
      tools: this.scopeTools,
      resources: this.scopeResources,
      prompts: this.scopePrompts,
      agents: this.scopeAgents,
      skills: this.scopeSkills,
    });
  }

  /**
   * Fail-fast at startup, so an entry never looks protected while anyone can use it:
   * - an entry declares `authorities` but no AuthoritiesEngine is configured to enforce them, or
   * - a rule (on an entry or in a profile) is malformed or checks nothing (`{}`, `{ roles: {} }`,
   *   `allOf: []`, a misspelled field...).
   * @internal
   */
  private validateAuthoritiesConfig(): void {
    assertEntryAuthorities(
      this._authoritiesEngine,
      this._authoritiesContextBuilder,
      this.collectEntriesWithAuthorities(),
      this.logger,
    );
  }

  async checkLateApp(app: LateAppRegistries): Promise<void> {
    const { tools, resources, prompts, agents, skills } = app;
    assertEntryAuthorities(
      this._authoritiesEngine,
      this._authoritiesContextBuilder,
      entriesWithAuthorities(app),
      this.logger,
    );
    // An app that is loading beside this one may still be refused: its hooks enforce nothing here yet
    const hooks = this.scopeHooks.withHeldHooks(app.id);
    const problems = findUnenforcedMetadata({ hooks, tools, resources, prompts, agents, skills });
    if (problems.length > 0) throw new UnenforcedMetadataError(problems);
    this.scopeSkills.assertNoCollision();
    // Their order is checked with the hooks of every loading app: the check of the last one sees a cycle of both
    checkHookOrder(hookRunsOf(this.scopeHooks.withHeldHooks()), (message) => this.logger.warn(message));
    // One at a time: lazy apps loading at once must not each set up a guard manager, the last one replacing the others
    const setup = this.lateGuardSetup.then(() => this.initGuardForDeclaredLimits(tools.getTools(true)));
    this.lateGuardSetup = setup.catch(() => undefined);
    await setup;
  }

  /**
   * Fail-fast at startup, so a field that asks a plugin for protection never silently does nothing:
   * an entry declares metadata only a plugin enforces (`approval`, `featureFlag`, ...) and no hook of
   * a plugin that enforces it reaches the entry. See `findUnenforcedMetadata`.
   * @internal
   */
  private validateEnforcedMetadata(): void {
    const problems = findUnenforcedMetadata({
      hooks: this.scopeHooks,
      tools: this.scopeTools,
      resources: this.scopeResources,
      prompts: this.scopePrompts,
      agents: this.scopeAgents,
      skills: this.scopeSkills,
    });
    if (problems.length > 0) throw new UnenforcedMetadataError(problems);
  }

  /** {@link validateEnforcedMetadata} for the jobs and workflows, once they are registered. */
  private validateEnforcedJobMetadata(): void {
    if (!this._scopeJobs || !this._scopeWorkflows) return;
    const problems = findUnenforcedJobMetadata(this, this._scopeJobs, this._scopeWorkflows);
    if (problems.length > 0) throw new UnenforcedMetadataError(problems);
  }

  /**
   * Register the sendElicitationResult system tool.
   * This tool is hidden by default and only shown to clients that don't support elicitation.
   */
  private async registerSendElicitationResultTool(_scopeRef: EntryOwnerRef): Promise<void> {
    try {
      const { SendElicitationResultTool } = await import('../elicitation/send-elicitation-result.tool.js');
      const toolRecord = normalizeTool(SendElicitationResultTool);
      const systemToolEntry = new ToolInstance(toolRecord, this.scopeProviders, {
        kind: 'scope',
        id: '_system',
        ref: SendElicitationResultTool,
      });
      this.scopeTools.registerToolInstance(systemToolEntry);
      this.logger.verbose('Registered sendElicitationResult system tool');
    } catch (error) {
      // Log error but don't fail scope initialization
      this.logger.warn(
        `Failed to register sendElicitationResult tool: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Get pagination configuration for list operations.
   * Returns the parsed pagination config from @FrontMcp metadata.
   */
  get pagination() {
    return this.metadata.pagination;
  }

  registryFlows(...flows: FlowType[]) {
    return this.scopeFlows.registryFlows(flows);
  }

  runFlow<Name extends FlowName>(
    name: Name,
    input: FlowInputOf<Name>,
    deps?: Map<Token, Type>,
  ): Promise<FlowOutputOf<Name> | undefined> {
    return this.scopeFlows.runFlow(name, input, deps);
  }

  /**
   * Find the registered flow that handles this HTTP request (by method +
   * `middleware.path` + `canActivate`), excluding `http:request` (which the
   * web-fetch handler runs directly for the MCP entry path). Lets the
   * Worker/web-fetch adapter dispatch auth/well-known/oauth flows the same way
   * the Express host routes them — without a middleware server.
   */
  async findHttpFlowName(request: ServerRequest): Promise<FlowName | undefined> {
    return this.scopeFlows.findHttpFlowName(request, SCOPE_NON_DISPATCHABLE_FLOWS);
  }

  async runFlowForOutput<Name extends FlowName>(
    name: Name,
    input: FlowInputOf<Name>,
    deps?: Map<Token, Type>,
  ): Promise<FlowOutputOf<Name>> {
    const result = await this.scopeFlows.runFlow(name, input, deps);
    if (result) {
      return result;
    }
    throw new FlowExitedWithoutOutputError();
  }

  /** What the keys of the HA manager and the transport bus start with: the same as the keys of the stored sessions. */
  private haKeysPrefix(): string {
    const { info, redis, transport } = this.metadata;
    const persistence = transport?.persistence;
    const store = (persistence && persistence.redis) || redis;
    return sessionKeysPrefix(store?.keyPrefix, info.name);
  }

  /**
   * Build the Redis client shared by the HA manager and the transport bus from `metadata.redis` (a
   * single node, a cluster, or the app's own client), or its subscriber; see `createHaRedisClient`.
   */
  private createHaRedisClient(
    ha: Pick<typeof import('../ha/index.js'), 'createHaRedisClient'>,
    label: 'ha' | 'ha-subscriber' = 'ha',
  ): NonNullable<typeof this.haRedisClient> {
    const client = ha.createHaRedisClient(this.metadata.redis, label, this.logger);
    if (label === 'ha-subscriber') this.haSubscriberClient = client;
    else this.haRedisClient = client;
    return client;
  }

  private async closeHaRedisClient(): Promise<void> {
    const clients = [this.haRedisClient, this.haSubscriberClient];
    this.haRedisClient = undefined;
    this.haSubscriberClient = undefined;
    for (const client of clients) {
      if (!client) continue;
      try {
        // The app's own client is behind a guard whose quit()/disconnect() close nothing
        await client.quit();
      } catch {
        client.disconnect();
      }
    }
  }

  /**
   * Shut down the scope and release resources.
   * Disconnects channel service connectors, unsubscribes event handlers,
   * and clears the channel event bus.
   */
  async shutdown(): Promise<void> {
    if (this.sessionRelayHandle) {
      try {
        await this.sessionRelayHandle.close();
      } catch (err) {
        this.logger.error('[HA] Session relay shutdown failed', { error: err });
      }
      this.sessionRelayHandle = undefined;
    }
    if (this.haManager) {
      try {
        await this.haManager.stop();
      } catch (err) {
        this.logger.error('[HA] Manager shutdown failed', { error: err });
      }
    }
    await this.closeHaRedisClient();
    await this.teardownChannels();
    this.httpRouteTable?.closeStreams();
  }

  /** Disconnect service channels (`onDisconnect()`) and drop channel subscriptions, once. */
  private async teardownChannels(): Promise<void> {
    const teardown = this._channelTeardown;
    if (!teardown) return;
    this._channelTeardown = undefined;
    try {
      await teardown();
    } catch (err) {
      this.logger.error('Channel teardown failed', { error: err });
    }
  }

  /**
   * Dispose of this scope, cleaning up all registries and native resources.
   * Call before process exit to prevent native mutex crashes from addons
   * (e.g., ONNX runtime) whose threads are still running during teardown.
   */
  async dispose(): Promise<void> {
    await this.emitDispose();
    await this.scopeProviders.runShutdownHooks(this.logger);
    this.scopeProviders.dispose();
    if (this.notificationService) {
      await this.notificationService.destroy();
    }
  }
}

/** The shared server providers' readiness checks, when that registry has them (a container's has not). */
function serverReadinessProbesIn(providers: ProviderRegistry): ServerReadinessProbes | undefined {
  try {
    return providers.get(ServerReadinessProbes);
  } catch {
    return undefined;
  }
}
