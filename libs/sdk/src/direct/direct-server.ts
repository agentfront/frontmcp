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
import { getAsyncContextMode, runRequestExclusive, sha256Hex } from '@frontmcp/utils';

import { withHostIssuer } from '../auth/session-scope-identity';
import {
  FlowControl,
  type EventPublisher,
  type EventPublishOptions,
  type EventReference,
  type ScopeEntry,
} from '../common';
import { type CallSurface } from '../common/availability';
import { inProcessCallerKey } from '../common/utils/issuer-subject.utils';
import { listAllOwnPages } from '../common/utils/list-all-pages.utils';
import { leaveRequest } from '../context/frontmcp-context-storage';
import { ErrorHandler, EventsNotEnabledError, InternalMcpError, toMcpError } from '../errors';
import { type Scope } from '../scope/scope.instance';
import { toolCallRefusal } from '../tool/tool-call-gate';
import { newInProcessSessionId } from '../transport/in-process-session-id';
import { toolCallErrorResult } from '../transport/mcp-handlers/call-tool-error.utils';
import { withMcpSurface } from '../transport/mcp-handlers/mcp-surface';
import { type ConnectOptions, type DirectClient } from './client.types';
import { directAuthInfo, type DirectAuthInfo } from './direct-auth-info';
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

/** The `AuthInfo` a direct call runs with: the caller `authContext` names, or an anonymous one, in its session. */
function buildAuthInfo(
  scope: Scope,
  authContext: DirectAuthContext | undefined,
  defaultSessionId: string,
): DirectAuthInfo {
  const caller = authContext && withHostIssuer(scope, authContext);
  return directAuthInfo(scope, caller, authContext?.sessionId ?? callerSessionId(caller, defaultSessionId));
}

/**
 * Calls without an explicit sessionId share a session only with calls from the same caller,
 * so one caller's session-scoped state is never visible to another.
 */
function callerSessionId(caller: DirectAuthContext | undefined, defaultSessionId?: string): string {
  const baseSessionId = defaultSessionId ?? newInProcessSessionId('direct');
  const callerKey = inProcessCallerKey(caller);
  return callerKey === undefined ? baseSessionId : `${baseSessionId}:${sha256Hex(callerKey)}`;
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
  private publisherInTurn?: EventPublisher;

  /**
   * @param scope - The endpoint this server serves
   * @param disposeOwner - Tears down what owns the scope (the whole server instance) when the server is disposed
   * @param options - Server-wide defaults: the `workerEnv` a call or client without its own reads
   */
  constructor(scope: Scope, disposeOwner?: () => Promise<void>, options?: DirectServerOptions) {
    this.servedScope = scope;
    this.disposeOwner = disposeOwner;
    this.defaultWorkerEnv = options?.workerEnv;
    this.defaultSessionId = newInProcessSessionId('direct');
    this.ready = Promise.resolve(); // Scope is already initialized
  }

  /** The scope this server serves, read-only. */
  get scope(): ScopeEntry {
    return this.servedScope;
  }

  /**
   * The publisher of this server's events, the same object each time; on a server without events, one that rejects.
   * Where requests take turns, a publish takes one.
   */
  get events(): EventPublisher {
    const publisher = this.servedScope.events?.publisher;
    if (!publisher) return { publish: () => Promise.reject(new EventsNotEnabledError()) };
    if (getAsyncContextMode() === 'native') return publisher;
    return (this.publisherInTurn ??= {
      publish: (event: string | EventReference<unknown>, data: unknown, options?: EventPublishOptions) =>
        runRequestExclusive(() => publisher.publish(event as string, data as Record<string, unknown>, options)),
    });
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
    const authInfo = buildAuthInfo(this.servedScope, options?.authContext, this.defaultSessionId);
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

  private assertNotDisposed(): void {
    if (this._isDisposed) {
      throw new InternalMcpError('DirectMcpServer has been disposed');
    }
  }

  /** Run a flow as its own request, after the refusal `refusalOf` answers, if any: both outside a request around it. */
  private executeFlow<T>(
    flowName: string,
    request: { method: string; params?: unknown },
    options?: DirectCallOptions,
    refusalOf?: (ctx: ReturnType<DirectMcpServerImpl['buildHandlerContext']>) => Promise<Error | undefined>,
  ): Promise<T> {
    const ctx = this.buildHandlerContext(options);
    // In a browser build without AsyncContext, calls take turns so an overlapping call never reads this one's
    // request context (a no-op on Node).
    return runRequestExclusive(() =>
      leaveRequest(async () => {
        const refusal = await refusalOf?.(ctx);
        if (refusal) throw refusal;
        return this.servedScope.runFlowForOutput(flowName as any, { request, ctx });
      }),
    );
  }

  /**
   * Run a flow and handle FlowControl exceptions.
   */
  private async runFlow<T>(
    flowName: string,
    request: { method: string; params?: unknown },
    options?: DirectCallOptions,
  ): Promise<T> {
    this.assertNotDisposed();
    try {
      return await this.executeFlow<T>(flowName, request, options);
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
    const items = await listAllOwnPages(method, async (cursor) => {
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
    this.assertNotDisposed();
    const toolArguments = args ?? {};
    try {
      return await this.executeFlow<CallToolResult>(
        'tools:call-tool',
        { method: 'tools/call', params: { name, arguments: toolArguments } },
        options,
        (ctx) => toolCallRefusal(this.servedScope, { name, args: toolArguments, ctx }),
      );
    } catch (error) {
      // What an MCP client gets: a protocol error rejects, any other failure is an isError result (#1705)
      return toolCallErrorResult(error, {
        toolName: name,
        logger: this.servedScope.logger.child('direct-server'),
      });
    }
  }

  async registerTool(definition: RuntimeToolDefinition): Promise<() => void> {
    this.assertNotDisposed();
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
    this.assertNotDisposed();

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
