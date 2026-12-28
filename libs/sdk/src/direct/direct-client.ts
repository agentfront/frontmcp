/**
 * Direct Client Implementation
 *
 * Connects to a FrontMCP server as an MCP client with LLM-aware response formatting.
 */

import { internalZ as z } from '@frontmcp/lazy-zod';
import {
  ElicitRequestSchema,
  ResourceUpdatedNotificationSchema,
  type CallToolResult,
  type CompleteResult,
  type ElicitRequestParams,
  type GetPromptResult,
  type Implementation,
  type ListPromptsResult,
  type ListResourcesResult,
  type ListResourceTemplatesResult,
  type ListToolsResult,
  type ReadResourceResult,
  type ServerCapabilities,
} from '@frontmcp/protocol';
import { captureRequest, fileExists, getAsyncContextMode, pathResolve, randomUUID } from '@frontmcp/utils';

import { loadProtocolClient } from '#protocol-client';

import { filledInSubjectOf } from '../common/utils/issuer-subject.utils';
import { listAllPages } from '../common/utils/list-all-pages.utils';
import { FrontMcpContextStorage } from '../context';
import { ELICITATION_META_KEY } from '../elicitation/elicitation-meta';
import { PublicMcpError, ToolCallError } from '../errors';
import { EventsClient } from '../event-client';
import { answerValidator } from '../schema/answer-validator';
import type { Scope } from '../scope/scope.instance';
import { SkillsExtensionClient, type SkillDirectoryResource, type SkillFile } from '../skill-client';
import type { SkillsExtensionEntry } from '../skill/sep-2640/sep-2640.skill-entry';
import {
  SkillsListResultSchema,
  SkillsLoadResultSchema,
  SkillsSearchResultSchema,
} from '../transport/mcp-handlers/skills-mcp.types';
import type {
  CallToolOptions,
  ClientInfo,
  CompleteOptions,
  ConnectOptions,
  DirectClient,
  ElicitationHandler,
  ElicitationRequest,
  ElicitationResponse,
  ExecuteJobOptions,
  ExecuteWorkflowOptions,
  JobExecutionResult,
  JobStatusResult,
  ListJobsOptions,
  ListJobsResult,
  ListSkillsOptions,
  ListSkillsResult,
  ListWorkflowsOptions,
  ListWorkflowsResult,
  LLMPlatform,
  LoadSkillsFormat,
  LoadSkillsOptions,
  LoadSkillsResult,
  McpLogLevel,
  SearchSkillsOptions,
  SearchSkillsResult,
  Sep2640IndexEntry,
  SkillAssetEntry,
  SkillAssetManifest,
  WorkflowExecutionResult,
  WorkflowStatusResult,
} from './client.types';
import { directEventsTransport } from './direct-events-transport';
import {
  detectPlatform,
  formatResultForPlatform,
  formatToolsForPlatform,
  type FormattedToolResult,
  type FormattedTools,
} from './llm-platform';
import { authInfoForToken } from './token-auth-info';

/** Any JSON-RPC result: the skills client checks what it reads itself. */
const anyResultSchema = z.record(z.string(), z.unknown());

/** A JSON-RPC error response: the server put the protocol's "MCP error <code>: " prefix in its message. */
type JsonRpcErrorMessage = { error: { code?: unknown; message: string } };

/** `message`, with an error's message as the server meant it, without the prefix the protocol client adds again. */
function withoutProtocolPrefix(message: unknown): unknown {
  const error = (message as Partial<JsonRpcErrorMessage> | null)?.error;
  if (typeof error?.message !== 'string') return message;
  const prefix = `MCP error ${String(error.code)}: `;
  if (!error.message.startsWith(prefix)) return message;
  return { ...(message as JsonRpcErrorMessage), error: { ...error, message: error.message.slice(prefix.length) } };
}

/**
 * `transport`, handing the protocol client each error with its "MCP error <code>: " prefix once. The server sends a
 * protocol error's message with that prefix and the protocol client adds it again, so a failed `readResource()` read
 * `MCP error -32603: MCP error -32603: Resource "demo://r" read failed: ...`.
 */
function receivingErrorsPrefixedOnce<T extends object>(transport: T): T {
  return new Proxy(transport, {
    set(target, property, value) {
      if (property !== 'onmessage' || typeof value !== 'function') return Reflect.set(target, property, value);
      const receive = value as (message: unknown, ...rest: unknown[]) => void;
      return Reflect.set(target, property, (message: unknown, ...rest: unknown[]) =>
        receive(withoutProtocolPrefix(message), ...rest),
      );
    },
  });
}

type NotificationHandler = (notification: { method: string; params?: unknown }) => void;

/**
 * DirectClient implementation that wraps an MCP client.
 *
 * Provides:
 * - Standard MCP operations (listTools, callTool, etc.)
 * - LLM-aware tool/result formatting based on detected platform
 * - Session and auth token management
 *
 * @internal Use `connect()` or LLM-specific helpers to create instances.
 */
export class DirectClientImpl implements DirectClient {
  // Use a flexible type to handle dynamic import type differences between ESM/CJS

  private readonly mcpClient: any;
  private readonly sessionId: string;
  private readonly clientInfo: ClientInfo;
  private readonly platform: LLMPlatform;
  private readonly serverInfo: Implementation;
  private readonly capabilities: ServerCapabilities;
  private closeServer?: () => Promise<void>;

  // Elicitation handlers
  private elicitationHandler?: ElicitationHandler;

  // Resource update handlers, each with the function that runs it in the request it was registered in
  private resourceUpdateHandlers = new Map<(uri: string) => void, (uri: string) => void>();

  // Generic notification handlers, kept the same way
  private notificationHandlers = new Map<NotificationHandler, NotificationHandler>();

  // Scope reference for build-time operations (collectSkillAssets)
  private scopeRef?: Scope;

  // Releases the scope when this client closes, for clients that share a scope (see `connect()`)
  private releaseScope?: () => Promise<void>;

  /** MCP Events: list event types and subscribe to them over this connection. */
  readonly events: EventsClient;

  /** The MCP Skills extension (SEP-2640) over this connection, each skill file checked against its entry. */
  private readonly skills: SkillsExtensionClient;

  private constructor(
    mcpClient: any,
    sessionId: string,
    clientInfo: ClientInfo,
    serverInfo: Implementation,
    capabilities: ServerCapabilities,
    eventsOptions?: ConnectOptions['events'],
  ) {
    this.mcpClient = mcpClient;
    this.sessionId = sessionId;
    this.clientInfo = clientInfo;
    this.platform = detectPlatform(clientInfo);
    this.serverInfo = serverInfo;
    this.capabilities = capabilities;
    const transport = directEventsTransport(mcpClient, (handler) => this.onNotification(handler));
    this.events = new EventsClient(transport, eventsOptions);
    this.skills = new SkillsExtensionClient({
      request: (method, params) => mcpClient.request({ method, params }, anyResultSchema),
    });
  }

  /**
   * Create a DirectClient connected to the given scope.
   *
   * @param scope - FrontMCP scope to connect to
   * @param options - Connection options
   * @param releaseScope - Runs when the client closes; the scope's owner disposes it otherwise
   * @returns Connected DirectClient instance
   *
   * @internal Use `connect()` or LLM-specific helpers instead.
   */
  static async create(
    scope: Scope,
    options?: ConnectOptions,
    releaseScope?: () => Promise<void>,
  ): Promise<DirectClient> {
    // Dynamic imports for tree-shaking
    const { createInMemoryServer } = await import('../transport/in-memory-server.js');

    const sessionId = options?.session?.id ?? `direct:${randomUUID()}`;
    const clientInfo = options?.clientInfo ?? { name: 'mcp-client', version: '1.0.0' };

    // Build auth info from options
    const authInfo: Record<string, unknown> = {};
    if (options?.authToken) {
      authInfo['token'] = options.authToken;
    }
    if (options?.session?.user) {
      authInfo['user'] = {
        iss: 'direct',
        ...options.session.user,
        sub: options.session.user?.sub ?? filledInSubjectOf({ token: options.authToken }),
      };
    }
    if (options?.session?.scopes) {
      authInfo['scopes'] = options.session.scopes;
    }
    if (options?.authToken) {
      Object.assign(authInfo, await authInfoForToken(scope, options.authToken));
    }

    // Create in-memory server with auth context
    const { clientTransport, close } = await createInMemoryServer(scope, {
      sessionId,
      authInfo: Object.keys(authInfo).length > 0 ? authInfo : undefined,
      workerEnv: options?.workerEnv,
    });

    try {
      const clientOptions = {
        capabilities: {
          ...(options?.onElicitation && { elicitation: { form: {}, url: {} } }),
          ...options?.capabilities,
        },
        jsonSchemaValidator: await answerValidator('The server', scope.logger),
      };

      const { Client } = await loadProtocolClient();
      const mcpClient = new Client(clientInfo, clientOptions);

      await mcpClient.connect(receivingErrorsPrefixedOnce(clientTransport));

      // Get server info from handshake
      const serverInfo = mcpClient.getServerVersion();
      const serverCapabilities = mcpClient.getServerCapabilities();

      if (!serverInfo) {
        throw new PublicMcpError('Failed to get server info from MCP handshake', 'HANDSHAKE_FAILED', 500);
      }
      if (!serverCapabilities) {
        throw new PublicMcpError('Failed to get server capabilities from MCP handshake', 'HANDSHAKE_FAILED', 500);
      }

      const client = new DirectClientImpl(
        mcpClient,
        sessionId,
        clientInfo,
        serverInfo,
        serverCapabilities,
        options?.events,
      );
      client.closeServer = close;
      client.scopeRef = scope;
      client.releaseScope = releaseScope;
      client.elicitationHandler = options?.onElicitation && inRequestOfGiver(options.onElicitation);

      // Set up internal handlers for notifications and requests
      // Note: MCP SDK uses typed notification/request handlers with zod schemas
      await client.setupNotificationHandlers(mcpClient);

      return client;
    } catch (error) {
      // Ensure server cleanup on any error during client setup
      await close();
      throw error;
    }
  }

  /**
   * Set up notification handlers for resource updates and elicitation.
   *
   * Uses MCP SDK's typed notification/request handlers:
   * - `ResourceUpdatedNotificationSchema` for resource update notifications
   * - `ElicitRequestSchema` for elicitation requests (server-to-client request, not notification)
   *
   * Wrapped in try-catch to gracefully handle SDK version differences.
   * @internal
   */
  private async setupNotificationHandlers(mcpClient: any): Promise<void> {
    try {
      // Handler for resource updated notifications
      if (typeof mcpClient.setNotificationHandler === 'function') {
        mcpClient.setNotificationHandler(
          ResourceUpdatedNotificationSchema,
          (notification: { method?: string; params?: { uri?: string } }) => {
            const uri = notification.params?.uri;
            if (uri) {
              this.resourceUpdateHandlers.forEach((h) => h(uri));
            }
            // Also forward to generic notification handlers
            this.notificationHandlers.forEach((h) =>
              h({
                method: notification.method ?? 'notifications/resources/updated',
                params: notification.params,
              }),
            );
          },
        );
      }

      // Fallback handler for generic notifications (used by onNotification)
      if (typeof mcpClient.setNotificationHandler === 'function') {
        mcpClient.fallbackNotificationHandler = (notification: { method: string; params?: unknown }) => {
          this.notificationHandlers.forEach((h) => h(notification));
        };
      }

      // Handler for elicitation requests (server-to-client request, not notification)
      // The client responds with an ElicitResult
      if (typeof mcpClient.setRequestHandler === 'function') {
        mcpClient.setRequestHandler(ElicitRequestSchema, async (request: { params?: ElicitRequestParams }) => {
          const params = request.params;
          if (params) {
            return this.handleElicitationRequestInternal(toElicitationRequest(params));
          }
          return { action: 'decline' };
        });
      }
    } catch {
      // SDK version may not support these schemas - handlers are optional
      // Fall back to no-op; subscriptions will still work via explicit calls
    }
  }

  /**
   * Handle an incoming elicitation request and return the result.
   * Used by `setRequestHandler` which expects a return value.
   * @internal
   */
  private async handleElicitationRequestInternal(params: ElicitationRequest): Promise<ElicitationResponse> {
    if (this.elicitationHandler) {
      try {
        return await this.elicitationHandler(params);
      } catch {
        // If handler throws, decline the elicitation
        return { action: 'decline' };
      }
    }
    // Auto-decline if no handler registered
    return { action: 'decline' };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Tool Operations (platform-formatted)
  // ─────────────────────────────────────────────────────────────────────────────

  async listTools(): Promise<FormattedTools> {
    // Every page: the formatted list carries no cursor, so a first-page-only
    // read (40 tools by default) could never be completed by the caller.
    const tools = await listAllPages('tools/list', async (cursor) => {
      const result: ListToolsResult = await this.mcpClient.listTools(cursor ? { cursor } : undefined);
      return { items: result.tools, nextCursor: result.nextCursor };
    });
    return formatToolsForPlatform(tools, this.platform);
  }

  async callTool(
    name: string,
    args?: Record<string, unknown>,
    options?: CallToolOptions,
  ): Promise<FormattedToolResult> {
    // The MCP client sends a progress token with the call when it has a progress callback
    const result = await this.mcpClient.callTool(
      { name, arguments: args ?? {} },
      undefined,
      options?.onProgress && { onprogress: inRequestOfGiver(options.onProgress) },
    );
    // An LLM platform's format has no place for isError, so a failed call rejects with the raw result
    if (result.isError && this.platform !== 'raw') throw new ToolCallError(name, result as CallToolResult);
    // The result type may vary depending on MCP SDK version
    // formatResultForPlatform handles both content-based and toolResult-based responses
    return formatResultForPlatform(result, this.platform);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Resource Operations (raw format)
  // ─────────────────────────────────────────────────────────────────────────────

  async listResources(): Promise<ListResourcesResult> {
    const resources = await listAllPages<ListResourcesResult['resources'][number]>('resources/list', async (cursor) => {
      const result = await this.mcpClient.listResources(cursor ? { cursor } : undefined);
      return { items: result.resources, nextCursor: result.nextCursor };
    });
    return { resources };
  }

  async readResource(uri: string): Promise<ReadResourceResult> {
    return this.mcpClient.readResource({ uri });
  }

  async listResourceTemplates(): Promise<ListResourceTemplatesResult> {
    const resourceTemplates = await listAllPages<ListResourceTemplatesResult['resourceTemplates'][number]>(
      'resources/templates/list',
      async (cursor) => {
        const result = await this.mcpClient.listResourceTemplates(cursor ? { cursor } : undefined);
        return { items: result.resourceTemplates, nextCursor: result.nextCursor };
      },
    );
    return { resourceTemplates };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Prompt Operations (raw format)
  // ─────────────────────────────────────────────────────────────────────────────

  async listPrompts(): Promise<ListPromptsResult> {
    const prompts = await listAllPages<ListPromptsResult['prompts'][number]>('prompts/list', async (cursor) => {
      const result = await this.mcpClient.listPrompts(cursor ? { cursor } : undefined);
      return { items: result.prompts, nextCursor: result.nextCursor };
    });
    return { prompts };
  }

  async getPrompt(name: string, args?: Record<string, string>): Promise<GetPromptResult> {
    return this.mcpClient.getPrompt({
      name,
      arguments: args,
    });
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Info
  // ─────────────────────────────────────────────────────────────────────────────

  getSessionId(): string {
    return this.sessionId;
  }

  getClientInfo(): ClientInfo {
    return this.clientInfo;
  }

  getServerInfo(): Implementation {
    return this.serverInfo;
  }

  getCapabilities(): ServerCapabilities {
    return this.capabilities;
  }

  getDetectedPlatform(): LLMPlatform {
    return this.platform;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Lifecycle
  // ─────────────────────────────────────────────────────────────────────────────

  async close(): Promise<void> {
    // Subscriptions hold timers and webhook secrets: end them while the connection can still unsubscribe
    await this.events.close();
    try {
      await this.mcpClient.close();
    } finally {
      // Ensure server cleanup runs even if mcpClient.close() throws
      await this.closeServer?.();
      // Release the scope (disposing it once nothing else uses it) to clean up providers, timers, and
      // native resources. Prevents mutex crashes from addons (ONNX runtime, etc.) during process exit.
      const releaseScope = this.releaseScope;
      this.releaseScope = undefined;
      try {
        await releaseScope?.();
      } catch {
        /* best-effort */
      }
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Skills Operations
  //
  // NOTE: Skills methods use `{} as any` for the response schema parameter because:
  // 1. Skills are FrontMCP-specific extensions, not part of the MCP protocol
  // 2. The server performs full schema validation using SkillsSearchResultSchema,
  //    SkillsLoadResultSchema, and SkillsListResultSchema
  // 3. The MCP SDK's client.request() validates responses using these schemas
  // 4. Schemas are shared between client and server
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Search for skills matching a query.
   *
   * @param query - Search query string
   * @param options - Optional search parameters (tags, tools, limit, requireAllTools)
   * @returns Search results with matching skills
   *
   * @remarks
   * Response is validated using `SkillsSearchResultSchema`.
   */
  async searchSkills(query: string, options?: SearchSkillsOptions): Promise<SearchSkillsResult> {
    return this.mcpClient.request(
      {
        method: 'skills/search',
        params: {
          query,
          ...options,
        },
      },
      SkillsSearchResultSchema,
    );
  }

  /**
   * Load skills by their IDs with full content.
   *
   * @param skillIds - Array of skill IDs to load
   * @param options - Optional load parameters (format, activateSession, policyMode)
   * @returns Loaded skills with instructions, tools, and metadata
   *
   * @remarks
   * Response is validated using `SkillsLoadResultSchema`.
   */
  async loadSkills<Format extends LoadSkillsFormat = 'full'>(
    skillIds: string[],
    options?: LoadSkillsOptions<Format>,
  ): Promise<LoadSkillsResult<Format>> {
    const result = await this.mcpClient.request(
      {
        method: 'skills/load',
        params: {
          skillIds,
          ...options,
        },
      },
      SkillsLoadResultSchema,
    );
    return result as LoadSkillsResult<Format>;
  }

  /**
   * List available skills with optional filtering and pagination.
   *
   * @param options - Optional list parameters: `cursor` from a previous page's `nextCursor`, or the deprecated
   *   `offset`, `limit`, `tags`, `sortBy`, `sortOrder` and `includeHidden`
   * @returns One page of skills, each with its SEP-2640 `uri`, `frontmatter` and `resources` when the server serves them
   *
   * @remarks
   * Response is validated using `SkillsListResultSchema`.
   */
  async listSkills(options?: ListSkillsOptions): Promise<ListSkillsResult> {
    return this.mcpClient.request(
      {
        method: 'skills/list',
        params: options ?? {},
      },
      SkillsListResultSchema,
    );
  }

  async getSkill(uri: string): Promise<SkillsExtensionEntry> {
    return this.skills.get(uri);
  }

  async readSkill(skill: SkillsExtensionEntry, ref?: string): Promise<SkillFile> {
    return this.skills.read(skill, ref);
  }

  async readDirectory(uri: string): Promise<SkillDirectoryResource[]> {
    return this.skills.readDirectory(uri);
  }

  /**
   * SEP-2640 convenience wrapper — see `DirectClient.listSep2640Skills`.
   *
   * Reads `skill://index.json` via `resources/read`, validates the
   * agentskills.io v0.2.0 schema URI, and returns the parsed entries.
   * Returns `[]` (with a console.warn) when the resource isn't present,
   * per SEP §Discovery: hosts MUST NOT treat absence as proof of zero
   * skills, but the convenience helper degrades gracefully.
   */
  async listSep2640Skills(): Promise<Sep2640IndexEntry[]> {
    let read;
    try {
      read = await this.mcpClient.readResource({ uri: 'skill://index.json' });
    } catch {
      // Index resource isn't exposed — common for servers that disable
      // discovery or only support direct read. Caller can still call
      // `readSkillUri()` if it knows a URI.
      return [];
    }
    const text = read.contents?.[0]?.text;
    if (typeof text !== 'string') return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      console.warn('[DirectClient] skill://index.json was not valid JSON');
      return [];
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { skills?: unknown }).skills)) {
      return [];
    }
    const doc = parsed as { $schema?: string; skills: Sep2640IndexEntry[] };
    if (doc.$schema && !doc.$schema.startsWith('https://schemas.agentskills.io/discovery/')) {
      console.warn(`[DirectClient] skill://index.json $schema "${doc.$schema}" is not an agentskills.io discovery URI`);
    }
    const ALLOWED_TYPES = new Set(['skill-md', 'mcp-resource-template', 'archive']);
    return doc.skills.filter((e): e is Sep2640IndexEntry => {
      if (!e || typeof e !== 'object') return false;
      const entry = e as Sep2640IndexEntry;
      if (typeof entry.type !== 'string' || !ALLOWED_TYPES.has(entry.type)) return false;
      if (typeof entry.url !== 'string' || !entry.url.startsWith('skill://')) return false;
      // `skill-md` MUST carry a name per SEP-2640 §Discovery.
      if (entry.type === 'skill-md' && typeof (entry as { name?: unknown }).name !== 'string') {
        return false;
      }
      return true;
    });
  }

  /**
   * SEP-2640 convenience wrapper — see `DirectClient.readSkillUri`.
   *
   * Performs `resources/read` on a `skill://` URI and returns the body
   * text directly. Throws when given a non-`skill://` URI to keep
   * callers from accidentally fetching unrelated resources through the
   * skill helper.
   */
  async readSkillTextUri(uri: string): Promise<string> {
    if (!uri.startsWith('skill://')) {
      throw new PublicMcpError(`readSkillTextUri: expected a skill:// URI, got "${uri}"`, 'INVALID_PARAMS', 400);
    }
    const read = await this.mcpClient.readResource({ uri });
    const text = read.contents?.[0]?.text;
    if (typeof text !== 'string') {
      throw new PublicMcpError(
        `readSkillTextUri: resource "${uri}" returned no text content; use readResource() for binary skill assets`,
        'INVALID_REQUEST',
        400,
      );
    }
    return text;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Elicitation Operations
  // ─────────────────────────────────────────────────────────────────────────────

  onElicitation(handler: ElicitationHandler): () => void {
    this.elicitationHandler = inRequestOfGiver(handler);
    return () => {
      this.elicitationHandler = undefined;
    };
  }

  async submitElicitationResult(elicitId: string, response: ElicitationResponse): Promise<FormattedToolResult> {
    return this.callTool('sendElicitationResult', { elicitId, ...response });
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Completion Operations
  // ─────────────────────────────────────────────────────────────────────────────

  async complete(options: CompleteOptions): Promise<CompleteResult> {
    return this.mcpClient.complete(options);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Resource Subscription Operations
  // ─────────────────────────────────────────────────────────────────────────────

  async subscribeResource(uri: string): Promise<void> {
    await this.mcpClient.subscribeResource({ uri });
  }

  async unsubscribeResource(uri: string): Promise<void> {
    await this.mcpClient.unsubscribeResource({ uri });
  }

  onResourceUpdated(handler: (uri: string) => void): () => void {
    this.resourceUpdateHandlers.set(handler, inRequestOfGiver(handler));
    return () => {
      this.resourceUpdateHandlers.delete(handler);
    };
  }

  onNotification(handler: NotificationHandler): () => void {
    this.notificationHandlers.set(handler, inRequestOfGiver(handler));
    return () => {
      this.notificationHandlers.delete(handler);
    };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Logging Operations
  // ─────────────────────────────────────────────────────────────────────────────

  async setLogLevel(level: McpLogLevel): Promise<void> {
    await this.mcpClient.setLoggingLevel(level);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Job Operations (via MCP tools)
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Call one of the job or workflow tools and parse its JSON answer. A failed call rejects with `ToolCallError`, with
   * the tool's error result; `whenNotServed` answers instead when the server has no such tool (it serves no jobs or
   * workflows).
   */
  private async callToolAndParseJson<T>(
    toolName: string,
    args: Record<string, unknown>,
    whenNotServed?: () => T,
  ): Promise<T> {
    const result = await this.mcpClient.callTool({ name: toolName, arguments: args });
    if (result.isError) {
      if (whenNotServed && result._meta?.code === 'TOOL_NOT_FOUND') return whenNotServed();
      throw new ToolCallError(toolName, result as CallToolResult);
    }
    const textContent = result.content?.find((c: { type: string }) => c.type === 'text');
    if (!textContent?.text) {
      throw new PublicMcpError(`No text content from ${toolName}`, 'EMPTY_RESPONSE', 500);
    }
    return JSON.parse(textContent.text) as T;
  }

  async listJobs(options?: ListJobsOptions): Promise<ListJobsResult> {
    return this.callToolAndParseJson('list_jobs', { ...options }, () => ({ jobs: [], count: 0 }));
  }

  async executeJob(
    name: string,
    input?: Record<string, unknown>,
    options?: ExecuteJobOptions,
  ): Promise<JobExecutionResult> {
    return this.callToolAndParseJson('execute_job', {
      name,
      input: input ?? {},
      background: options?.background ?? false,
    });
  }

  async getJobStatus(runId: string): Promise<JobStatusResult> {
    return this.callToolAndParseJson('get_job_status', { runId });
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Workflow Operations (via MCP tools)
  // ─────────────────────────────────────────────────────────────────────────────

  async listWorkflows(options?: ListWorkflowsOptions): Promise<ListWorkflowsResult> {
    return this.callToolAndParseJson('list_workflows', { ...options }, () => ({ workflows: [], count: 0 }));
  }

  async executeWorkflow(
    name: string,
    input?: Record<string, unknown>,
    options?: ExecuteWorkflowOptions,
  ): Promise<WorkflowExecutionResult> {
    return this.callToolAndParseJson('execute_workflow', {
      name,
      input: input ?? {},
      background: options?.background ?? false,
    });
  }

  async getWorkflowStatus(runId: string): Promise<WorkflowStatusResult> {
    return this.callToolAndParseJson('get_workflow_status', { runId });
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Build-Time Asset Collection
  // ─────────────────────────────────────────────────────────────────────────────

  async collectSkillAssets(): Promise<SkillAssetManifest> {
    const scope = this.scopeRef;
    if (!scope?.skills) return { entries: [] };

    const skills = scope.skills.getSkills({ includeHidden: true });
    const entries: SkillAssetEntry[] = [];

    for (const skill of skills) {
      const baseDir = (skill as { getBaseDir?: () => string | undefined }).getBaseDir?.();
      const meta = skill.metadata;

      const entry: SkillAssetEntry = {
        skillName: meta.name,
        baseDir,
        description: meta.description,
        tags: meta.tags,
        license: meta.license,
      };

      // Collect instruction file path if file-based
      if (meta.instructions && typeof meta.instructions === 'object' && 'file' in meta.instructions) {
        const filePath = (meta.instructions as { file: string }).file;
        const resolved = filePath.startsWith('/') ? filePath : baseDir ? pathResolve(baseDir, filePath) : undefined;

        // In bundled environments, baseDir may resolve incorrectly (e.g., to the SDK dist).
        // If the resolved path doesn't exist, try resolving from cwd (the project root during build).
        if (resolved && (await fileExists(resolved))) {
          entry.instructionFile = resolved;
        } else if (!filePath.startsWith('/')) {
          // Search from project root using a glob-like walk for the relative path
          const fromCwd = findFileFromRoot(process.cwd(), filePath, meta.name);
          if (fromCwd) {
            entry.instructionFile = fromCwd.absolute;
            entry.baseDir = fromCwd.baseDir;
          }
        }
      } else if (meta.instructions) {
        try {
          entry.instructionContent = await skill.loadInstructions();
        } catch {
          // Left unset so the installer reports the skill as skipped rather than writing an empty body
        }
      }
      if (typeof meta.instructions === 'string') {
        const loaded = await scope.skills.loadSkill(meta.id ?? meta.name).catch(() => undefined);
        if (loaded?.skill.bundleVersion !== undefined) entry.bundleVersion = loaded.skill.bundleVersion;
      }

      // Collect resource directory paths
      const resources = skill.getResources?.();
      if (resources) {
        entry.resources = {};
        for (const key of ['references', 'examples', 'scripts', 'assets'] as const) {
          const p = resources[key];
          if (p) {
            const base = entry.baseDir || baseDir;
            const resolved = p.startsWith('/') ? p : base ? pathResolve(base, p) : undefined;
            if (resolved && (await fileExists(resolved))) {
              entry.resources[key] = resolved;
            }
          }
        }
      }

      entries.push(entry);
    }

    return { entries };
  }
}

/**
 * A callback that code in a request (a tool, for example) gives to the client, bound to that request: it answers for
 * that code, not for the request whose message calls it. Given outside a request, or in work that every request shares,
 * it stays as it is, and so it does without native async context, where the request running now may be another one.
 */
function inRequestOfGiver<A extends unknown[], R>(callback: (...args: A) => R): (...args: A) => R {
  const giver = new FrontMcpContextStorage().getStore();
  if (getAsyncContextMode() !== 'native' || !giver || giver.bindingsOnly) return callback;
  const request = captureRequest();
  return (...args) => request.run(() => callback(...args));
}

/** The question an `elicitation/create` request asks, with the id and expiry the in-process server sends in `_meta`. */
function toElicitationRequest(params: ElicitRequestParams): ElicitationRequest {
  const { _meta, ...question } = params;
  const sent = _meta?.[ELICITATION_META_KEY] as Partial<Pick<ElicitationRequest, 'elicitId' | 'expiresAt'>> | undefined;
  const elicitId = sent?.elicitId ?? ('elicitationId' in question ? question.elicitationId : '');
  return { ...question, elicitId, expiresAt: sent?.expiresAt ?? 0 } as ElicitationRequest;
}

/**
 * Search for a relative file path (e.g., './docs/foo.md') starting from a root directory.
 * Walks src/ subdirectories to find the file when baseDir from stack-walking is incorrect
 * in bundled environments. Several skills can declare the same relative path, so a match is
 * only returned when it is unambiguous: the sole match, or the one in a directory named
 * after the skill.
 */
function findFileFromRoot(
  root: string,
  relativePath: string,
  skillName: string,
): { absolute: string; baseDir: string } | undefined {
  const fs = require('fs');
  const path = require('path');

  // Strip leading ./ from relative path
  const cleanRelative = relativePath.replace(/^\.\//, '');

  // Try common source directories
  const searchDirs = ['src', '.'];
  for (const srcDir of searchDirs) {
    const srcRoot = path.join(root, srcDir);
    if (!fs.existsSync(srcRoot)) continue;

    const matches: { absolute: string; baseDir: string }[] = [];
    walkForFile(srcRoot, cleanRelative, fs, path, matches);
    if (matches.length === 0) continue;
    if (matches.length === 1) return matches[0];

    const namedAfterSkill = matches.filter((match) => path.basename(match.baseDir) === skillName);
    return namedAfterSkill.length === 1 ? namedAfterSkill[0] : undefined;
  }
  return undefined;
}

function walkForFile(
  dir: string,
  targetRelative: string,
  fs: typeof import('fs'),
  path: typeof import('path'),
  matches: { absolute: string; baseDir: string }[],
  maxDepth = 10,
): void {
  // Check if targetRelative exists relative to this dir
  const candidate = path.join(dir, targetRelative);
  if (fs.existsSync(candidate)) {
    matches.push({ absolute: candidate, baseDir: dir });
  }

  if (maxDepth <= 0) return;

  // Recurse into subdirectories
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (
        entry.isDirectory() &&
        !entry.name.startsWith('.') &&
        entry.name !== 'node_modules' &&
        entry.name !== 'dist'
      ) {
        walkForFile(path.join(dir, entry.name), targetRelative, fs, path, matches, maxDepth - 1);
      }
    }
  } catch {
    // Ignore read errors
  }
}
