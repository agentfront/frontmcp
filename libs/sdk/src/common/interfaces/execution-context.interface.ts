// file: libs/sdk/src/common/interfaces/execution-context.interface.ts

import {
  AUTH_PROVIDERS_ACCESSOR,
  buildAuthContext,
  isFrontMcpCredentials,
  providerHeadersCredentials,
  type AuthProvidersAccessor,
  type CredentialOriginsSource,
  type FrontMcpAuthContext,
  type FrontMcpFetchInit,
} from '@frontmcp/auth';
import { type Token } from '@frontmcp/di';
import { type AuthInfo, type CallToolResult } from '@frontmcp/protocol';
import { getRuntimeContext, heldTurn, randomUUID, type RuntimeContext } from '@frontmcp/utils';

import { unconfiguredAuthProviders } from '../../auth/vault/unconfigured-auth-providers';
import { ConfigService } from '../../builtin/config/providers/config.service';
import { FRONTMCP_CONTEXT, type FrontMcpContext } from '../../context';
import { workerEnvOf } from '../../context/frontmcp-context-storage';
import { runCallInInputScope } from '../../context/input-scope';
import { inRequestOf } from '../../context/request-owner';
import { type RunningTool } from '../../context/running-tool';
import { CalledToolError, passesThroughCallTool } from '../../errors/called-tool.error';
import { EventsNotEnabledError } from '../../errors/event.errors';
import { failureOf } from '../../errors/mcp-answer';
import { DependencyNotFoundError, RequestContextNotAvailableError, ToolError } from '../../errors/mcp.error';
import { ProviderNotAvailableError } from '../../errors/provider.errors';
import { OffloadService } from '../../offload/offload.service';
import type { OffloadCallOptions, OffloadFunction, OffloadModuleRef } from '../../offload/offload.types';
import { type CallSurface } from '../availability';
import { type ScopeEntry } from '../entries';
import { type ToolLookupScope } from '../utils/tool-lookup.utils';
import { type EventPublisher } from './event.interface';
import { FlowControl } from './flow.interface';
import { type ProviderRegistryInterface } from './internal';
import { type FrontMcpLogger } from './logger.interface';

/** The publisher of a server without events: publishing there is a mistake its author must see. */
const eventsNotEnabledPublisher: EventPublisher = {
  publish: () => Promise.reject(new EventsNotEnabledError()),
};

/**
 * Base constructor arguments for all execution contexts.
 */
export type ExecutionContextBaseArgs = {
  providers: ProviderRegistryInterface;
  logger: FrontMcpLogger;
  authInfo: Partial<AuthInfo>;
  signal?: AbortSignal;
  /** The id of the run this execution belongs to, when it has a stored one (a job's run); unset, a fresh id. */
  runId?: string;
};

/** Where a `this.callTool()` runs: the scope whose `tools:call-tool` flow takes it, and what it sends there. */
export interface ToolCallRoute {
  scope: Pick<ScopeEntry, 'runFlow'> & Partial<ToolLookupScope>;
  /** The name of the tool there; by default the name called. */
  name?: string;
  /** The caller context the call carries instead of an in-process call's `internalCall`. */
  callerCtx?: Record<string, unknown>;
}

/**
 * Abstract base class for execution contexts (tools, resources, prompts, etc.).
 * Provides common functionality for dependency injection, logging, and flow control.
 */
export abstract class ExecutionContextBase<Out = unknown> {
  private providers: ProviderRegistryInterface;

  /** The auth info the flow that created this context passed; `authInfo` returns it. */
  private readonly _authInfo: Partial<AuthInfo>;

  /** Unique identifier for this execution run: a job's is the id of its stored run (and a workflow step's, its workflow run's). */
  protected readonly runId: string;
  protected readonly logger: FrontMcpLogger;

  /** Current stage name for tracking/debugging */
  protected activeStage = 'init';

  /** Error if execution failed */
  private _error?: Error;

  /** Cached auth context (built lazily on first access) */
  private _authContext?: FrontMcpAuthContext;
  /** The request context `_authContext` was built from: a context that outlives one request rebuilds it for the next */
  private _authContextSource?: FrontMcpContext;

  /**
   * Aborts when the call is stopped: the request is cancelled, or a timeout of the entry passes. Pass it to `fetch`
   * and other cancellable work; `offload()` terminates its worker with it. Undefined where the caller gives none.
   */
  readonly signal?: AbortSignal;

  /** @internal Set by ToolInstance: the tool whose context this is, which its late calls run as */
  declare _toolInternal?: RunningTool;

  /** @internal The turn this context was made in, where requests take turns (a browser build without `AsyncContext`) */
  readonly _turnInternal = heldTurn();

  constructor(args: ExecutionContextBaseArgs) {
    const { providers, logger, authInfo, signal } = args;
    this.runId = args.runId ?? randomUUID();
    this.providers = providers;
    this.logger = logger;
    this._authInfo = authInfo;
    this.signal = signal;
  }

  /**
   * Get the current FrontMcpContext.
   *
   * Provides access to requestId, traceId, sessionId, authInfo,
   * timing marks, request metadata, transport, and context-aware fetch.
   *
   * @throws RequestContextNotAvailableError if called outside of a context scope
   */
  get context(): FrontMcpContext {
    try {
      return this.providers.get(FRONTMCP_CONTEXT);
    } catch {
      // Context not available (likely called during initialization or outside request scope)
      throw new RequestContextNotAvailableError();
    }
  }

  /**
   * Get the FrontMcpAuthContext for the current request.
   *
   * Provides typed access to user identity, roles, permissions, scopes,
   * and convenience methods like `hasRole()`, `hasPermission()`, `hasScope()`.
   *
   * Custom fields from `ExtendFrontMcpAuthContext` are available if pipes
   * are configured in `@FrontMcp({ authorities: { pipes } })`: tools, resources,
   * prompts, agents and jobs run them before any hook or `execute()` reads `this.auth`.
   *
   * @example
   * ```typescript
   * if (!this.auth.hasRole('admin')) throw new Error('Admin required');
   * const tenantId = this.auth.claims['tenantId'];
   * ```
   */
  get auth(): FrontMcpAuthContext {
    const source = this.tryGetContext();
    if (this._authContext && this._authContextSource === source) return this._authContext;
    this._authContextSource = source;

    // The request context is the source of truth (it is populated as the request is authenticated);
    // the constructor's copy only fills what the request context does not carry.
    const authorities = this.scope.metadata.authorities;
    this._authContext = buildAuthContext(
      this.resolveAuthSource(),
      authorities?.claimsMapping,
      undefined,
      authorities?.claimsResolver,
    );
    if (authorities?.pipes?.length) {
      this.logger.warn(
        '`this.auth` was read before the `authorities.pipes` ran for this context; the fields they add are undefined.',
      );
    }
    return this._authContext;
  }

  /**
   * Build `this.auth` with the server's `authorities.pipes` applied. Pipes can be async, so whatever
   * creates this context (the tool, resource and agent flows, the job runner) awaits this before
   * any hook or `execute()` reads `this.auth`. Without pipes it does nothing: `this.auth` is built
   * on first read.
   *
   * @internal
   */
  async loadAuthContext(): Promise<void> {
    const authorities = this.scope.metadata.authorities;
    const pipes = authorities?.pipes;
    if (!pipes?.length) return;
    this._authContextSource = this.tryGetContext();
    this._authContext = await buildAuthContext(
      this.resolveAuthSource(),
      authorities?.claimsMapping,
      pipes,
      authorities?.claimsResolver,
    );
  }

  private resolveAuthSource(): Partial<AuthInfo> {
    const fromContext = this.tryGetContext()?.authInfo;
    if (!fromContext) return this._authInfo;
    const merged: Record<string, unknown> = { ...this._authInfo };
    for (const [key, value] of Object.entries(fromContext)) {
      if (value !== undefined) merged[key] = value;
    }
    return merged as Partial<AuthInfo>;
  }

  /**
   * Try to get the context, returning undefined if not available.
   *
   * Use this when context may not be available (e.g., during initialization).
   */
  tryGetContext(): FrontMcpContext | undefined {
    try {
      return this.providers.get(FRONTMCP_CONTEXT as Token<FrontMcpContext>);
    } catch {
      return undefined;
    }
  }

  /** @deprecated Read the caller from `this.auth`. Kept in 2.0 for its session fields, which no other accessor has. */
  get authInfo(): Partial<AuthInfo> {
    return this._authInfo;
  }

  /**
   * Get authentication information for the current request.
   *
   * Prefers context.authInfo when available (the recommended source),
   * falls back to the legacy authInfo property for backward compatibility.
   *
   * Returns Partial<AuthInfo> because auth info is progressively populated
   * during the request lifecycle. Callers should check for required fields.
   */
  getAuthInfo(): Partial<AuthInfo> {
    const ctx = this.tryGetContext();
    if (ctx) {
      return ctx.authInfo;
    }
    return this._authInfo;
  }

  /**
   * Get a child logger with request context attached.
   *
   * The logger includes requestId, traceId, and sessionId in its context.
   */
  protected get contextLogger(): FrontMcpLogger {
    try {
      return this.context.getLogger(this.logger);
    } catch {
      // Fallback if context not available
      return this.logger;
    }
  }

  /**
   * Get a dependency from the provider registry.
   * @throws Error if the dependency is not found
   */
  get<T>(token: Token<T>): T {
    return this.providers.get(token);
  }

  /**
   * Get the current scope.
   */
  get scope(): ScopeEntry {
    return this.providers.getScope();
  }

  /** Try to get a dependency, returning undefined if not found; only a registered provider that fails to resolve warns. */
  tryGet<T>(token: Token<T>): T | undefined {
    try {
      return this.providers.get(token);
    } catch (e) {
      if (e instanceof ProviderNotAvailableError || e instanceof DependencyNotFoundError) return undefined;
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.warn(`Failed to get provider ${String(token)}: ${msg}`);
      return undefined;
    }
  }

  /** The credentials of the providers `@FrontMcp({ authProvidersVault })` registers, read for the current caller. */
  get authProviders(): AuthProvidersAccessor {
    return (this.tryGet(AUTH_PROVIDERS_ACCESSOR) as AuthProvidersAccessor | undefined) ?? unconfiguredAuthProviders;
  }

  /** Publishes the server's events to their subscribers: `await this.events.publish(OrderCreated, data)`. */
  get events(): EventPublisher {
    return this.scope.events?.publisher ?? eventsNotEnabledPublisher;
  }

  /**
   * Invoke another registered tool from inside the current execution context.
   *
   * Used by tools, skill actions, agents, CodeCall scripts, and jobs to
   * compose with internal helper tools (e.g. operations registered by
   * `@frontmcp/plugin-skilled-openapi`'s OpenAPI internal-tool adapter).
   *
   * Trust model: the call runs the standard `tools:call-tool` flow but tags
   * the request ctx with `internalCall: true`, which the flow honors as a
   * trusted in-process invocation. This bypasses the external-call gate that
   * blocks `tools/call` for tools with `metadata.visibility === 'internal'`.
   * Public and hidden tools are reachable through this helper too.
   *
   * Authority/authorization checks still run — an internal call carries the
   * same `authInfo` as the surrounding request, so ABAC/RBAC guards apply.
   *
   * The called tool runs in the request this context belongs to, with its caller, token, session and headers, also when
   * the code calls late: from a timer, or from a listener that another request sets off. They stay as they were: a
   * token that expired or a session that ended since is not checked again. An event's context names its caller but
   * keeps no request: its late call runs in the running one when that is of the same caller (with that one's token and
   * grants), else in a new one that names its caller and has no headers and no session (a `createInMemoryServer()`
   * client whose `authInfo` names nobody keeps its session). Two callers that nobody is signed in for are the same one
   * only with the same anonymous id or session. A channel's belongs to the event it was made for; in `onReply()`, and for
   * the one a service connection has for all its events, it is the running request.
   *
   * In a browser build without `AsyncContext` a late call takes a turn, as a request does, unless the running request
   * is of the same caller: it then runs in that one, which must await it. A request that another entry point of the
   * page made for the same user, or for nobody who is signed in, must await it too; the call then runs in the turn of
   * that one, in the request of this context. A request that awaits a call of a context another caller's request made
   * waits for itself.
   *
   * `availableWhen.surface`: the call carries {@link callToolSurface}. From a tool, resource or
   * prompt that is none (in-process dispatch, which no surface restricts); a job's call carries
   * `'job'`, an agent's `'agent'`, and an HTTP trigger's `'http-trigger'`, so a tool whose `surface`
   * leaves that caller out answers as an unknown tool.
   *
   * A tool declared in `@Agent({ tools })` reaches what the agent's model may call: the agent's own tools, and the
   * tools `execution.inheritParentTools` and `swarm` offer it from the scope the agent is registered in. A call of one
   * of the latter runs the tool the model is offered, as the model's call does (agent surface, no `internalCall`).
   *
   * @param name Tool name, or one qualified with its app's id: `owner.name`.
   * @param args Tool arguments — validated by the tool's input schema.
   * @param opts Optional progress token / abort signal forwarded into `_meta`, and the `idempotencyKey` the called tool
   *   reads as `this.idempotencyKey` (an `idempotent` tool replays its stored result for a repeated key).
   * @returns The tool's `CallToolResult`, also when it is an error result (`isError: true`): a result is what the
   *   called tool answered (a remote tool's error result, a result a hook reshaped), so it is returned as it is.
   * @throws CalledToolError (`CALLED_TOOL_FAILED`) when the called tool failed, thrown or with `this.fail()`, or the
   *   flow around it refused the call (`TOOL_NOT_FOUND`, `INVALID_INPUT` when `args` fail its input schema, a
   *   guard's limit, ...). Its `cause` is that error, `innerCode` its code and `innerTool` the name called. Uncaught,
   *   it fails this caller with `CALLED_TOOL_FAILED`, a message naming the called tool and, when its error is public,
   *   why (masked in production when it is internal), and `innerCode` / `innerTool` in `_meta`.
   * @throws A signal the client or the user must handle, unwrapped (see `passesThroughCallTool`): input required,
   *   credentials or authorization required, a missing client capability, task augmentation, the elicitation
   *   fallback. Rethrow it from a `catch`, so the client still sees it.
   */
  async callTool(
    name: string,
    args?: Record<string, unknown>,
    opts?: { progressToken?: string | number; signal?: AbortSignal; idempotencyKey?: string },
  ): Promise<CallToolResult> {
    const route = this.callToolRoute(name);
    const scope = route.scope as unknown as {
      runFlow: (
        flowName: 'tools:call-tool',
        input: { request: unknown; ctx: unknown },
      ) => Promise<CallToolResult | undefined>;
    };
    const requestMeta: Record<string, unknown> = {};
    if (opts?.progressToken !== undefined) requestMeta['progressToken'] = opts.progressToken;
    const request = {
      method: 'tools/call' as const,
      params: {
        name: route.name ?? name,
        arguments: args ?? {},
        ...(Object.keys(requestMeta).length > 0 && { _meta: requestMeta }),
      },
    };
    const surface = this.callToolSurface();
    const ctx = {
      authInfo: this.getAuthInfo(),
      requestId: this.tryGetContext()?.requestId ?? this.runId,
      ...(route.callerCtx ?? { internalCall: true as const, ...(surface && { surface }) }),
      ...(opts?.signal && { signal: opts.signal }),
      ...(opts?.idempotencyKey && { idempotencyKey: opts.idempotencyKey }),
    };
    let result: CallToolResult | undefined;
    try {
      result = await inRequestOf(this, () =>
        // What the called tool asks the client is keyed under this call, on protocol 2026-07-28
        runCallInInputScope(this.tryGetContext(), request.params.name, request.params.arguments, () =>
          scope.runFlow('tools:call-tool', { request, ctx }),
        ),
      );
    } catch (error) {
      // `this.fail(error)` fails the flow with a FlowControl carrying the error: the error is what failed
      const failure = failureOf(error);
      if (passesThroughCallTool(failure)) throw failure;
      throw new CalledToolError(name, failure);
    }
    if (!result) {
      throw new Error(`callTool("${name}") returned no result`);
    }
    return result;
  }

  /**
   * The surface (`availableWhen.surface`) a {@link callTool} from this context calls on. None by
   * default: a tool, resource or prompt composing with other tools is in-process dispatch. Contexts
   * that are callers of their own (jobs, agents, HTTP triggers) name their surface.
   */
  protected callToolSurface(): CallSurface | undefined {
    return undefined;
  }

  /**
   * Where a {@link callTool} of `name` runs: this context's scope, unless a context with tools of its own (an agent)
   * holds that tool, or this context's scope sends it on (an agent's private scope, for a tool of the scope the agent
   * is registered in that its model is offered).
   */
  protected callToolRoute(name: string): ToolCallRoute {
    const scope = this.scope as ScopeEntry & { toolCallRoute?: (name: string) => ToolCallRoute | undefined };
    return scope.toolCallRoute?.(name) ?? { scope };
  }

  /**
   * Run an exported function of another module in a worker thread of the server's pool, so CPU-heavy work does not
   * block the server, and resolve with what it returns (Node only).
   *
   * The worker receives only `args`, by structured clone, and the environment variables of `offload.env`: no DI
   * container, request, session or credentials. The result comes back by structured clone.
   *
   * @param moduleRef The module (an absolute path or `file:` URL) and the name of its exported function.
   * @param args The function's arguments.
   * @param options `budgetMs` (default `offload.budgetMs`) and the `signal` that stops it (default `this.signal`).
   * @throws OffloadBudgetExceededError past the budget, OffloadAbortedError when stopped, OffloadNotCloneableError,
   *   OffloadUnsupportedRuntimeError off Node, InvalidOffloadCallError for a reference it cannot run.
   *
   * @example
   * ```typescript
   * import type { parseRepo } from './parse-repo';
   * const tree = await this.offload<typeof parseRepo>({ module: join(__dirname, 'parse-repo.js'), export: 'parseRepo' }, [root]);
   * ```
   */
  async offload<Fn extends OffloadFunction = (...args: unknown[]) => unknown>(
    moduleRef: OffloadModuleRef,
    args: Parameters<Fn>,
    options: OffloadCallOptions = {},
  ): Promise<Awaited<ReturnType<Fn>>> {
    const result = await this.get(OffloadService).run(
      { kind: 'function', moduleRef, args },
      {
        label: moduleRef.export ?? 'default',
        budgetMs: options.budgetMs,
        signal: options.signal ?? this.signal,
        logger: this.logger,
      },
    );
    return result as Awaited<ReturnType<Fn>>;
  }

  /**
   * Fail the execution and trigger error handling.
   *
   * A message (`this.fail('City "Pariss" not found; did you mean Paris?')`) is public: the model, or the client,
   * reads it as it is, in production too (see `failureFor`). An error keeps its own code when it is a FrontMCP
   * error (`ToolError`, `PublicMcpError`, ...); a plain `Error` is answered as the entry's execution error, with its
   * message masked in production, exactly as when it is thrown.
   *
   * @throws Always: a `FlowControl` of type `'fail'` carrying the error's message, with the error on
   *   `originalError`. A surrounding `try`/`catch` catches it like any error, so rethrow a `FlowControl` there, or
   *   call `this.fail()` outside the `try`.
   */
  protected fail(err: Error | string): never {
    const error = typeof err === 'string' ? this.failureFor(err) : err;
    this._error = error;
    FlowControl.fail(error);
  }

  /** The public error `this.fail(message)` fails with: a `ToolError` (`TOOL_ERROR`). */
  protected failureFor(message: string): Error {
    return new ToolError(message);
  }

  /**
   * Mark the current execution stage (for debugging/tracking).
   */
  mark(stage: string): void {
    this.activeStage = stage;
  }

  /**
   * Fetch a URL with context-aware header injection.
   *
   * When FrontMcpContext is available, delegates to ctx.fetch() which:
   * - Sends the caller's token only to origins in `fetch.forwardCallerTokenTo`
   * - Sends the request's x-frontmcp-* headers only to origins in `fetch.forwardCustomHeadersTo`
   * - Auto-injects W3C traceparent and x-request-id headers for distributed tracing
   * - Does not follow redirects while it forwards the caller's token or headers
   * - Refuses a destination `fetch.egress` refuses (by default loopback, private, link-local and cloud metadata)
   * - With `credentials: { provider, connection? }`, sends the headers of the caller's credential for that provider
   *   and connection (the default one without `connection`)
   *
   * Without a request context it sends the request as it is, under `fetch.egress` still.
   */
  async fetch(input: RequestInfo | URL, init?: FrontMcpFetchInit | RequestInit): Promise<Response> {
    const ctx = this.fetchContext(init);
    if (ctx) return ctx.fetch(input, init);
    const { egressSendFor } = await import('../../context/egress/egress-fetch.js');
    return egressSendFor(this.scope.metadata.fetch?.egress)(input, (init ?? {}) as RequestInit);
  }

  /**
   * The request context `fetch()` runs through. For a request with `credentials: { provider }`, it
   * applies the headers this context's auth providers (`this.authProviders`) resolve for that provider.
   */
  protected fetchContext(init?: FrontMcpFetchInit | RequestInit): FrontMcpContext | undefined {
    const ctx = this.tryGetContext();
    if (
      !ctx ||
      ctx.credentialMiddleware ||
      !isFrontMcpCredentials((init as FrontMcpFetchInit | undefined)?.credentials)
    ) {
      return ctx;
    }
    let accessor: AuthProvidersAccessor | undefined;
    try {
      accessor = this.providers.get(AUTH_PROVIDERS_ACCESSOR);
    } catch {
      this.logger.warn(
        'fetch(): credentials.provider was given, but no auth providers are configured; sent without them',
      );
      return ctx;
    }
    const origins = accessor as Partial<CredentialOriginsSource>;
    ctx.setCredentialMiddleware(
      providerHeadersCredentials(
        (providerName, connection) => accessor.headers(providerName, { connection }),
        (providerName) => origins.originsOf?.(providerName),
      ),
    );
    return ctx;
  }

  /**
   * Get the current error, if any.
   */
  protected get error(): Error | undefined {
    return this._error;
  }

  /**
   * Get the ConfigService for typed environment variable access.
   *
   * Available when ConfigPlugin is installed. Provides methods like:
   * - get(key, defaultValue?) - Get env var with optional default
   * - getRequired(key) - Get required env var (throws if missing)
   * - getNumber(key, defaultValue?) - Get as number
   * - getBoolean(key, defaultValue?) - Get as boolean
   * - has(key) - Check if env var exists
   *
   * @throws Error if ConfigPlugin is not installed
   */
  get config(): ConfigService {
    // ConfigService class serves as its own DI token; cast needed for type compatibility
    return this.providers.get(ConfigService as unknown as Token<ConfigService>);
  }

  // ---- Platform bindings ----

  /**
   * The hosting platform's bindings for the current request — on a Cloudflare Worker, the `env`
   * object holding KV namespaces, D1 databases, R2 buckets, Durable Object namespaces, `[vars]`
   * and secrets. `undefined` where the request carries no such object: Node/Express and stdio.
   *
   * A direct server (`create()`, `FrontMcpInstance.createDirect()`, `connect()`) has the bindings
   * its caller passes: `DirectCallOptions.workerEnv` for one call, `ConnectOptions.workerEnv` for a
   * client, or the server-wide default `create({ workerEnv })` — so a server embedded in a Durable
   * Object, queue consumer or custom route reaches its KV, D1 and R2. `undefined` when none is passed.
   *
   * The SDK never writes `process.env`. The Worker entry that `frontmcp build --target cloudflare`
   * generates copies string bindings into it on the first request (unless the worker sets
   * `nodejs_compat_do_not_populate_process_env`); an entry you write yourself around
   * `createWebFetchHandler` or `getServerlessHandlerAsync()` does not. Every binding, string or
   * not, is here.
   *
   * @example
   * ```typescript
   * const kv = this.workerEnv?.['MY_KV'] as KVNamespace | undefined;
   * ```
   */
  get workerEnv(): Readonly<Record<string, unknown>> | undefined {
    return workerEnvOf(this.tryGetContext());
  }

  // ---- Runtime context helpers ----

  /**
   * Get the current runtime context (platform, runtime, deployment, env).
   */
  get runtimeContext(): RuntimeContext {
    return getRuntimeContext();
  }

  /**
   * Check if running on a specific OS platform.
   * @param platform - 'darwin' (macOS), 'linux', 'win32' (Windows), etc.
   */
  isPlatform(platform: RuntimeContext['os']): boolean {
    return this.runtimeContext.os === platform;
  }

  /**
   * Check if running in a specific JavaScript runtime.
   * @param runtime - 'node', 'browser', 'edge', 'bun', 'deno'
   */
  isRuntime(runtime: RuntimeContext['runtime']): boolean {
    return this.runtimeContext.runtime === runtime;
  }

  /**
   * Check if running in a specific deployment mode.
   * @param deployment - 'serverless' or 'standalone'
   */
  isDeployment(deployment: RuntimeContext['deployment']): boolean {
    return this.runtimeContext.deployment === deployment;
  }

  /**
   * Check if running in a specific environment.
   * @param env - 'production', 'development', 'test', etc.
   */
  isEnv(env: RuntimeContext['env']): boolean {
    return this.runtimeContext.env === env;
  }
}
