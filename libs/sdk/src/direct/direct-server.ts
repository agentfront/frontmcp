/**
 * DirectMcpServerImpl - Implementation of DirectMcpServer
 *
 * Provides programmatic access to FrontMCP servers by bypassing the HTTP transport
 * layer and invoking flows directly on the Scope instance.
 */

import {
  type AuthInfo,
  type CallToolResult,
  type GetPromptResult,
  type ListPromptsResult,
  type ListResourcesResult,
  type ListResourceTemplatesResult,
  type ListToolsResult,
  type ReadResourceResult,
} from '@frontmcp/protocol';
import { isFrontMcpError, randomUUID, runRequestExclusive, sha256Hex } from '@frontmcp/utils';

import { FlowControl, type EventPublisher, type ScopeEntry } from '../common';
import { type CallSurface } from '../common/availability';
import { listAllPages } from '../common/utils/list-all-pages.utils';
import { ErrorHandler, EventsNotEnabledError, InternalMcpError, toMcpError } from '../errors';
import { type Scope } from '../scope/scope.instance';
import { toolCallRefusal } from '../tool/tool-call-gate';
import { protocolErrorOf } from '../transport/mcp-handlers/mcp-error.utils';
import { withMcpSurface } from '../transport/mcp-handlers/mcp-surface';
import { type ConnectOptions, type DirectClient } from './client.types';
import {
  type DirectAuthContext,
  type DirectCallOptions,
  type DirectListOptions,
  type DirectMcpServer,
  type DirectRequestMetadata,
  type DirectServerOptions,
  type DirectWorkerEnv,
  type RuntimeToolDefinition,
} from './direct.types';
import { registerRuntimeTool } from './runtime-tools';

/**
 * Build AuthInfo from DirectAuthContext for flow execution.
 * Returns Partial<AuthInfo> since direct calls may not have full auth context.
 */
function buildAuthInfo(authContext?: DirectAuthContext, defaultSessionId?: string): Partial<AuthInfo> | undefined {
  if (!authContext && !defaultSessionId) {
    return undefined;
  }

  // Build minimal auth info - flows handle missing fields gracefully
  const sessionId = authContext?.sessionId ?? callerSessionId(authContext, defaultSessionId);
  // UserClaim requires both 'iss' (issuer) and 'sub' (subject)
  const user = authContext?.user
    ? { iss: 'direct', sub: authContext.user.sub ?? 'direct', ...authContext.user }
    : { iss: 'direct', sub: 'direct' };
  const clientId = user.sub ?? 'direct';

  // Build auth info object, only including token if provided
  const authInfo: Partial<AuthInfo> = {
    sessionId,
    user,
    scopes: authContext?.scopes ?? [],
    clientId,
    extra: authContext?.extra,
  };

  // Only add token if explicitly provided (don't coerce to empty string)
  if (authContext?.token !== undefined) {
    authInfo.token = authContext.token;
  }

  return authInfo;
}

/**
 * Calls without an explicit sessionId share a session only with calls from the same caller,
 * so one caller's session-scoped state is never visible to another.
 */
function callerSessionId(authContext: DirectAuthContext | undefined, defaultSessionId?: string): string {
  const baseSessionId = defaultSessionId ?? `direct:${randomUUID()}`;
  const subject = authContext?.user?.sub;
  const issuer = authContext?.user?.['iss'];
  const callerIdentity = subject
    ? JSON.stringify([typeof issuer === 'string' ? issuer : 'direct', subject])
    : authContext?.token;
  return callerIdentity ? `${baseSessionId}:${sha256Hex(callerIdentity)}` : baseSessionId;
}

/**
 * Implementation of DirectMcpServer that bypasses HTTP transport
 * and invokes flows directly on a Scope instance.
 */
export class DirectMcpServerImpl implements DirectMcpServer {
  private readonly servedScope: Scope;
  readonly ready: Promise<void>;
  private _isDisposed = false;
  private readonly defaultSessionId: string;
  private errorHandler?: ErrorHandler;
  private readonly disposeOwner?: () => Promise<void>;
  private readonly defaultWorkerEnv?: DirectWorkerEnv;

  /**
   * @param scope - The endpoint this server serves
   * @param disposeOwner - Tears down what owns the scope (the whole server instance) when the server is disposed
   * @param options - Server-wide defaults: the `workerEnv` a call or client without its own reads
   */
  constructor(scope: Scope, disposeOwner?: () => Promise<void>, options?: DirectServerOptions) {
    this.servedScope = scope;
    this.disposeOwner = disposeOwner;
    this.defaultWorkerEnv = options?.workerEnv;
    this.defaultSessionId = `direct:${randomUUID()}`;
    this.ready = Promise.resolve(); // Scope is already initialized
  }

  /** The scope this server serves, read-only. */
  get scope(): ScopeEntry {
    return this.servedScope;
  }

  /** The publisher of this server's events; on a server without events, one that rejects. */
  get events(): EventPublisher {
    return this.servedScope.events?.publisher ?? { publish: () => Promise.reject(new EventsNotEnabledError()) };
  }

  /**
   * Build the MCP handler context that flows expect.
   * This simulates what the transport layer creates from HTTP request, including the surface an
   * MCP request arrives on, so `availableWhen.surface` applies to direct calls as it does to MCP ones.
   */
  private buildHandlerContext(options?: DirectCallOptions): {
    authInfo?: Partial<AuthInfo>;
    metadata?: DirectRequestMetadata;
    platformEnv?: DirectWorkerEnv;
    ownRequest: true;
    surface: CallSurface;
  } {
    const authInfo = buildAuthInfo(options?.authContext, this.defaultSessionId);
    // The call's bindings, else the server's (#706): the request context the flow registry creates
    // for this call holds them as `platformEnv`, which `this.workerEnv` reads.
    const platformEnv = options?.workerEnv ?? this.defaultWorkerEnv;
    return withMcpSurface(this.servedScope, {
      authInfo,
      metadata: options?.metadata,
      ...(platformEnv !== undefined ? { platformEnv } : {}),
      // Its own request with its own caller, also when made while another request runs
      ownRequest: true,
    });
  }

  /**
   * Run a flow and handle FlowControl exceptions.
   */
  private async runFlow<T>(
    flowName: string,
    request: { method: string; params?: unknown },
    options?: DirectCallOptions,
    refusalOf?: (ctx: ReturnType<DirectMcpServerImpl['buildHandlerContext']>) => Promise<Error | undefined>,
  ): Promise<T> {
    if (this._isDisposed) {
      throw new InternalMcpError('DirectMcpServer has been disposed');
    }

    const ctx = this.buildHandlerContext(options);

    try {
      // All MCP operations go through the standard flow system
      // Cast required: flowName is a string but runFlowForOutput expects specific flow type union.
      // The flow names used here are all valid MCP flow names from the SDK.

      // Each call is its own request: in a browser build without AsyncContext, calls take turns so
      // an overlapping call never reads this one's request context (a no-op on Node).
      return await runRequestExclusive(async () => {
        const refusal = await refusalOf?.(ctx);
        if (refusal) throw refusal;
        return this.servedScope.runFlowForOutput(flowName as any, { request, ctx });
      });
    } catch (e) {
      if (e instanceof FlowControl && e.type === 'respond') {
        return e.output as T;
      }
      // Logged here, once, since no request handler reports a direct call's failure
      const failure = toDirectFailure(e);
      this.errorHandler ??= new ErrorHandler({ logger: this.servedScope.logger.child('direct-server') });
      this.errorHandler.logError(toMcpError(failure), { flowName });
      throw failure;
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // Tool Operations
  // ─────────────────────────────────────────────────────────────────

  /**
   * Run a list flow: the one page `options` asks for, or every page joined into one result (#678).
   * Every page is read with the same call options, so with the same caller and session.
   */
  private async runListFlow<TResult extends { nextCursor?: string }, TKey extends keyof TResult & string>(
    flowName: string,
    method: string,
    itemsKey: TKey,
    options?: DirectListOptions,
  ): Promise<TResult> {
    const fetchPage = (cursor: string | undefined) =>
      this.runFlow<TResult>(flowName, { method, params: cursor === undefined ? {} : { cursor } }, options);

    if (options?.paginate || options?.cursor !== undefined) return fetchPage(options?.cursor);

    let first: TResult | undefined;
    const items = await listAllPages(method, async (cursor) => {
      const page = await fetchPage(cursor);
      first ??= page;
      return { items: page[itemsKey] as unknown[] | undefined, nextCursor: page.nextCursor };
    });
    const { nextCursor: _lastPageCursor, ...rest } = first ?? ({} as TResult);
    return { ...rest, [itemsKey]: items } as unknown as TResult;
  }

  async listTools(options?: DirectListOptions): Promise<ListToolsResult> {
    return this.runListFlow<ListToolsResult, 'tools'>('tools:list-tools', 'tools/list', 'tools', options);
  }

  async callTool(name: string, args?: Record<string, unknown>, options?: DirectCallOptions): Promise<CallToolResult> {
    const toolArguments = args ?? {};
    try {
      return await this.runFlow<CallToolResult>(
        'tools:call-tool',
        { method: 'tools/call', params: { name, arguments: toolArguments } },
        options,
        (ctx) => toolCallRefusal(this.servedScope, { name, args: toolArguments, ctx }),
      );
    } catch (error) {
      throw protocolFailureOf(error);
    }
  }

  async registerTool(definition: RuntimeToolDefinition): Promise<() => void> {
    if (this._isDisposed) {
      throw new InternalMcpError('DirectMcpServer has been disposed');
    }
    return registerRuntimeTool(this.servedScope, definition);
  }

  // ─────────────────────────────────────────────────────────────────
  // Resource Operations
  // ─────────────────────────────────────────────────────────────────

  async listResources(options?: DirectListOptions): Promise<ListResourcesResult> {
    return this.runListFlow<ListResourcesResult, 'resources'>(
      'resources:list-resources',
      'resources/list',
      'resources',
      options,
    );
  }

  async listResourceTemplates(options?: DirectListOptions): Promise<ListResourceTemplatesResult> {
    return this.runListFlow<ListResourceTemplatesResult, 'resourceTemplates'>(
      'resources:list-resource-templates',
      'resources/templates/list',
      'resourceTemplates',
      options,
    );
  }

  async readResource(uri: string, options?: DirectCallOptions): Promise<ReadResourceResult> {
    return this.runFlow<ReadResourceResult>(
      'resources:read-resource',
      { method: 'resources/read', params: { uri } },
      options,
    );
  }

  // ─────────────────────────────────────────────────────────────────
  // Prompt Operations
  // ─────────────────────────────────────────────────────────────────

  async listPrompts(options?: DirectListOptions): Promise<ListPromptsResult> {
    return this.runListFlow<ListPromptsResult, 'prompts'>('prompts:list-prompts', 'prompts/list', 'prompts', options);
  }

  async getPrompt(name: string, args?: Record<string, string>, options?: DirectCallOptions): Promise<GetPromptResult> {
    return this.runFlow<GetPromptResult>(
      'prompts:get-prompt',
      { method: 'prompts/get', params: { name, arguments: args } },
      options,
    );
  }

  // ─────────────────────────────────────────────────────────────────
  // Job Operations - delegate to MCP tools
  // ─────────────────────────────────────────────────────────────────

  async listJobs(options?: DirectCallOptions): Promise<CallToolResult> {
    return this.callTool('list_jobs', {}, options);
  }

  async executeJob(
    name: string,
    input?: Record<string, unknown>,
    options?: DirectCallOptions & { background?: boolean },
  ): Promise<CallToolResult> {
    return this.callTool(
      'execute_job',
      { name, input: input ?? {}, background: options?.background ?? false },
      options,
    );
  }

  async getJobStatus(runId: string, options?: DirectCallOptions): Promise<CallToolResult> {
    return this.callTool('get_job_status', { runId }, options);
  }

  // ─────────────────────────────────────────────────────────────────
  // Workflow Operations - delegate to MCP tools
  // ─────────────────────────────────────────────────────────────────

  async listWorkflows(options?: DirectCallOptions): Promise<CallToolResult> {
    return this.callTool('list_workflows', {}, options);
  }

  async executeWorkflow(
    name: string,
    input?: Record<string, unknown>,
    options?: DirectCallOptions & { background?: boolean },
  ): Promise<CallToolResult> {
    return this.callTool(
      'execute_workflow',
      { name, input: input ?? {}, background: options?.background ?? false },
      options,
    );
  }

  async getWorkflowStatus(runId: string, options?: DirectCallOptions): Promise<CallToolResult> {
    return this.callTool('get_workflow_status', { runId }, options);
  }

  // ─────────────────────────────────────────────────────────────────
  // Client Connections
  // ─────────────────────────────────────────────────────────────────

  async connect(sessionIdOrOptions?: string | ConnectOptions): Promise<DirectClient> {
    if (this._isDisposed) {
      throw new InternalMcpError('DirectMcpServer has been disposed');
    }

    const given: ConnectOptions | undefined =
      typeof sessionIdOrOptions === 'string' ? { session: { id: sessionIdOrOptions } } : sessionIdOrOptions;
    // A client without bindings of its own uses the server's (#706)
    const workerEnv = given?.workerEnv ?? this.defaultWorkerEnv;
    const options: ConnectOptions | undefined = workerEnv !== undefined ? { ...given, workerEnv } : given;

    // No release callback: the scope belongs to this server, so closing a client leaves it to the others
    const { DirectClientImpl } = await import('./direct-client.js');
    return DirectClientImpl.create(this.servedScope, options);
  }

  // ─────────────────────────────────────────────────────────────────
  // Lifecycle
  // ─────────────────────────────────────────────────────────────────

  async dispose(): Promise<void> {
    if (this._isDisposed) return;
    this._isDisposed = true;

    // Let plugins release what they hold outside the scope (e.g. WebMCP registrations)
    await this.servedScope.emitDispose();

    // Cleanup transport service if exists
    if (this.servedScope.transportService) {
      try {
        await this.servedScope.transportService.destroy();
      } catch (err) {
        // Log but don't throw - cleanup should be best-effort
        console.debug('DirectMcpServer cleanup warning:', err);
      }
    }

    await this.disposeOwner?.();
  }
}

/**
 * A `tools/call` failure the MCP spec answers as a protocol error (an unknown tool, a malformed call, a missing client
 * capability) rejects a direct call with the same JSON-RPC error `connect()` and MCP clients get (#1704). Any other
 * failure is returned as it is.
 */
function protocolFailureOf(error: unknown): unknown {
  if (!isFrontMcpError(error) || (error as { outcome?: unknown }).outcome !== 'protocol') return error;
  return protocolErrorOf(error, { method: 'tools/call' });
}

/** The error a direct call rejects with: FlowControl is a control flow mechanism, not an error. */
function toDirectFailure(error: unknown): unknown {
  if (!(error instanceof FlowControl)) return error;
  // For `fail`, propagate the original error (set by FlowControl.fail)
  // so PublicMcpError messages reach the CLI/HTTP error formatter
  // intact instead of being flattened to "Unknown error".
  if (error.type === 'fail') {
    const original = (error as { originalError?: Error }).originalError;
    if (original instanceof Error) return original;
  }
  // For other flow control types (abort, etc.), include details in error
  const details = error.output ? `: ${JSON.stringify(error.output)}` : '';
  return new InternalMcpError(`Flow ended with ${error.type}${details}`);
}
