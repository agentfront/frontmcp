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
import { captureRequest, fileExists, getAsyncContextMode, pathResolve, type ProviderToolNames } from '@frontmcp/utils';

import { loadProtocolClient } from '#protocol-client';

import { listAllOwnPages } from '../common/utils/list-all-pages.utils';
import { FrontMcpContextStorage } from '../context';
import { ELICITATION_META_KEY } from '../elicitation/elicitation-meta';
import { PublicMcpError, ToolCallError } from '../errors';
import { EventsClient } from '../event-client';
import { answerValidatorOf } from '../schema/answer-validator';
import type { Scope } from '../scope/scope.instance';
import { SkillsExtensionClient, type SkillDirectoryResource, type SkillFile } from '../skill-client';
import { isSkillUri, SKILL_URI_SCHEME } from '../skill/sep-2640/sep-2640.constants';
import type { SkillsExtensionEntry } from '../skill/sep-2640/sep-2640.skill-entry';
import { disk } from '../skill/skill-files';
import { isHiddenFile } from '../skill/skill-hidden-files';
import { newInProcessSessionId } from '../transport/in-process-session-id';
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
  SkillAssetEntry,
  SkillAssetManifest,
  WorkflowExecutionResult,
  WorkflowStatusResult,
} from './client.types';
import { directAuthInfo, type DirectAuthInfo } from './direct-auth-info';
import { directEventsTransport } from './direct-events-transport';
import {
  detectPlatform,
  formatResultForPlatform,
  formatToolsForPlatform,
  providerToolNamesFor,
  type FormattedToolResult,
  type FormattedTools,
} from './llm-platform';
import { authInfoForToken } from './token-auth-info';

/** Any JSON-RPC result: the skills client checks what it reads itself. */
const anyResultSchema = z.record(z.string(), z.unknown());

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
  /** The provider names of the last `listTools()`, so `callTool()` takes the name the model calls back with. */
  private providerToolNames?: ProviderToolNames;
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
    const transport = directEventsTransport(mcpClient, (handler) => this.onNotification(handler), capabilities);
    this.events = new EventsClient(transport, eventsOptions);
    this.skills = new SkillsExtensionClient({
      request: (method, params) => mcpClient.request({ method, params }, anyResultSchema),
      capabilities: () => capabilities,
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

    const sessionId = options?.session?.id ?? newInProcessSessionId('direct');
    const clientInfo = options?.clientInfo ?? { name: 'mcp-client', version: '1.0.0' };

    const authInfo = await connectAuthInfo(scope, options, sessionId);

    // Create in-memory server with auth context
    const { clientTransport, close } = await createInMemoryServer(scope, {
      sessionId,
      isOwnSession: options?.session?.id === undefined,
      authInfo,
      workerEnv: options?.workerEnv,
    });

    try {
      const clientCapabilities = {
        capabilities: {
          ...(options?.onElicitation && { elicitation: { form: {}, url: {} } }),
          ...options?.capabilities,
        },
        jsonSchemaValidator: answerValidatorOf('The server', scope.logger),
      };

      const { Client } = await loadProtocolClient();
      const mcpClient = new Client(clientInfo, clientCapabilities);

      // The server sends a protocol error's message with its "MCP error <code>: " prefix, and the MCP SDK v2 client
      // adds none, so an error reaches the caller with the prefix once.
      await mcpClient.connect(clientTransport);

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
    const tools = await listAllOwnPages('tools/list', async (cursor) => {
      const result: ListToolsResult = await this.mcpClient.listTools(cursor ? { cursor } : undefined);
      return { items: result.tools, nextCursor: result.nextCursor };
    });
    // A name the model was given keeps its tool for the client's life, so an answer to an older list still calls it
    this.providerToolNames = providerToolNamesFor(tools, this.platform, this.providerToolNames);
    return formatToolsForPlatform(tools, this.platform, this.providerToolNames);
  }

  async callTool(
    name: string,
    args?: Record<string, unknown>,
    options?: CallToolOptions,
  ): Promise<FormattedToolResult> {
    // A model calls a tool by the name listTools() gave it
    const toolName = this.providerToolNames?.toMcp(name) ?? name;
    // The MCP client sends a progress token with the call when it has a progress callback
    const result = await this.mcpClient.callTool(
      { name: toolName, arguments: args ?? {} },
      undefined,
      options?.onProgress && { onprogress: inRequestOfGiver(options.onProgress) },
    );
    // An LLM platform's format has no place for isError, so a failed call rejects with the raw result
    if (result.isError && this.platform !== 'raw') throw new ToolCallError(toolName, result as CallToolResult);
    return formatResultForPlatform(result, this.platform);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Resource Operations (raw format)
  // ─────────────────────────────────────────────────────────────────────────────

  async listResources(): Promise<ListResourcesResult> {
    const resources = await listAllOwnPages<ListResourcesResult['resources'][number]>(
      'resources/list',
      async (cursor) => {
        const result = await this.mcpClient.listResources(cursor ? { cursor } : undefined);
        return { items: result.resources, nextCursor: result.nextCursor };
      },
    );
    return { resources };
  }

  async readResource(uri: string): Promise<ReadResourceResult> {
    return this.mcpClient.readResource({ uri });
  }

  async listResourceTemplates(): Promise<ListResourceTemplatesResult> {
    const resourceTemplates = await listAllOwnPages<ListResourceTemplatesResult['resourceTemplates'][number]>(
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
    const prompts = await listAllOwnPages<ListPromptsResult['prompts'][number]>('prompts/list', async (cursor) => {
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
        method: 'frontmcp/skills/search',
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
        method: 'frontmcp/skills/load',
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
   * One page of `skills/list` (SEP-2640).
   *
   * @param options - The `cursor` of the page, from a previous page's `nextCursor`
   * @returns The page's skill entries, each with its `uri`, `frontmatter` and `resources`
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
   * SEP-2640 convenience wrapper — see `DirectClient.readSkillUri`.
   *
   * Performs `resources/read` on a `skill://` URI and returns the body
   * text directly. Throws when given a non-`skill://` URI to keep
   * callers from accidentally fetching unrelated resources through the
   * skill helper.
   */
  async readSkillTextUri(uri: string): Promise<string> {
    if (!isSkillUri(uri)) {
      throw new PublicMcpError(`readSkillTextUri: expected a skill:// URI, got "${uri}"`, 'INVALID_PARAMS', 400);
    }
    // The server matches the scheme as it lists it, in lower case
    const listedUri = `${SKILL_URI_SCHEME}${uri.slice(SKILL_URI_SCHEME.length)}`;
    const read = await this.mcpClient.readResource({ uri: listedUri });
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
   * the tool's error result, and a protocol error with the client's `McpError`; `whenNotServed` answers instead when
   * the server has no such tool (it serves no jobs or workflows).
   */
  private async callToolAndParseJson<T>(
    toolName: string,
    args: Record<string, unknown>,
    whenNotServed?: () => T,
  ): Promise<T> {
    let result: Awaited<ReturnType<typeof this.mcpClient.callTool>>;
    try {
      result = await this.mcpClient.callTool({ name: toolName, arguments: args });
    } catch (error) {
      // An unknown tool is a JSON-RPC -32602 error whose data.code is TOOL_NOT_FOUND (#1704)
      if (whenNotServed && isToolNotFound(error)) return whenNotServed();
      throw error;
    }
    if (result.isError) throw new ToolCallError(toolName, result as CallToolResult);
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
            if (!resolved || !(await fileExists(resolved))) continue;
            // These are paths on the disk, which a Worker build's own reader takes for files it cannot bundle
            if (base && (await isHiddenFile(base, resolved, disk))) {
              scope.logger.warn(
                `Left out ${key}/ of skill "${meta.name}": a name in the path of ${resolved} begins with a dot`,
              );
            } else {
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

/** Whether a call was refused as one to a tool the server does not serve: -32602 with `data.code: TOOL_NOT_FOUND`. */
function isToolNotFound(error: unknown): boolean {
  const data = (error as { data?: unknown } | null)?.data;
  return typeof data === 'object' && data !== null && (data as { code?: unknown }).code === 'TOOL_NOT_FOUND';
}

/**
 * The `AuthInfo` a `connect()` client's requests run with: the caller its `authToken` verifies to, else the user and
 * scopes `session` names (or an anonymous caller), with the token, in the client's session.
 */
async function connectAuthInfo(
  scope: Scope,
  options: ConnectOptions | undefined,
  sessionId: string,
): Promise<DirectAuthInfo> {
  const token = options?.authToken;
  const verified = token ? await authInfoForToken(scope, token) : {};
  if (verified.user && verified.extra) {
    return { ...(verified as DirectAuthInfo), extra: { ...verified.extra, sessionId }, sessionId };
  }
  return directAuthInfo(
    scope,
    { ...(token ? { token } : {}), user: options?.session?.user, scopes: options?.session?.scopes },
    sessionId,
  );
}
