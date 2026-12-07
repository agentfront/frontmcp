/**
 * Direct Client Types
 *
 * Types for connecting to FrontMCP servers as an MCP client with LLM-aware responses.
 */

import type {
  ClientCapabilities,
  CompleteResult,
  GetPromptResult,
  Implementation,
  ListPromptsResult,
  ListResourcesResult,
  ListResourceTemplatesResult,
  LoggingLevel,
  Progress,
  ReadResourceResult,
  ServerCapabilities,
} from '@frontmcp/protocol';

import type { EventsClient, EventsClientOptions } from '../event-client';
import type { SkillDirectoryResource, SkillFile } from '../skill-client';
import type { SkillsExtensionEntry } from '../skill/sep-2640/sep-2640.skill-entry';
import type { DirectWorkerEnv } from './direct.types';
import type { FormattedToolResult, FormattedTools } from './llm-platform';

// Re-export platform-specific types for convenience
export type { FormattedTools, FormattedToolResult };

/**
 * SEP-2640 (`skill://index.json`) discovery entry. Discriminated union
 * mirroring `SkillIndexEntry` from `@frontmcp/sdk/skill/sep-2640`.
 *
 * Per SEP-2640 §Discovery: `name` is required for `"skill-md"` entries
 * (it MUST equal the skill's frontmatter `name`), omitted for
 * `"mcp-resource-template"` entries (the URL is a template, not a
 * concrete skill), and optional for `"archive"` entries.
 */
export interface Sep2640SkillEntry {
  type: 'skill-md';
  name: string;
  description: string;
  url: string;
}
export interface Sep2640ResourceTemplateEntry {
  type: 'mcp-resource-template';
  description: string;
  url: string;
}
export interface Sep2640ArchiveEntry {
  type: 'archive';
  name?: string;
  description: string;
  url: string;
}
export type Sep2640IndexEntry = Sep2640SkillEntry | Sep2640ResourceTemplateEntry | Sep2640ArchiveEntry;

/**
 * Supported LLM platforms for tool/result formatting.
 *
 * - `openai`: OpenAI function calling format
 * - `claude`: Anthropic Claude tool format
 * - `langchain`: LangChain tool schema format
 * - `vercel-ai`: Vercel AI SDK tool format
 * - `raw`: Raw MCP protocol format (no transformation)
 */
export type LLMPlatform = 'openai' | 'claude' | 'langchain' | 'vercel-ai' | 'raw';

// ═══════════════════════════════════════════════════════════════════════════
// Skills Types
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Options for searching skills.
 */
export interface SearchSkillsOptions {
  /** Filter by specific tags */
  tags?: string[];
  /** Filter by specific tools (skills must reference these tools) */
  tools?: string[];
  /** Maximum number of results (1-50, default: 10) */
  limit?: number;
  /** Require all specified tools to be available */
  requireAllTools?: boolean;
}

/**
 * A single skill search result item.
 */
export interface SkillSearchResultItem {
  /** Unique skill identifier */
  id: string;
  /** Display name */
  name: string;
  /** Description of what the skill does */
  description: string;
  /** Relevance score (0-1) */
  score: number;
  /** Tags associated with the skill */
  tags?: string[];
  /** Tools referenced by this skill with availability info */
  tools: Array<{ name: string; available: boolean }>;
  /** Source of the skill */
  source: 'local' | 'external';
  /** Version of the bundle a skill registered at runtime came from, such as a Skilled OpenAPI bundle skill */
  bundleVersion?: string;
}

/**
 * Result of searching for skills.
 */
export interface SearchSkillsResult {
  /** List of matching skills */
  skills: SkillSearchResultItem[];
  /** Total number of matching skills */
  total: number;
  /** Whether there are more results beyond this page */
  hasMore: boolean;
  /** Guidance message for using the results */
  guidance: string;
}

/**
 * What `skills/load` sends each skill as. `'full'` (default): `instructions`, `parameters`, each tool's `inputSchema`,
 * and `formattedContent`, a markdown rendering that holds them all again. `'markdown'`: `formattedContent` alone,
 * without `instructions` and `parameters`, so each part is sent once. `'instructions-only'`: as `'full'` without the
 * tool schemas, in `tools` or `formattedContent`.
 */
export type LoadSkillsFormat = 'full' | 'markdown' | 'instructions-only';

/**
 * Options for loading skills. Without a type argument, `format` takes the values 1.11.0 took, so the result keeps
 * `instructions` a string; annotate a markdown load as `LoadSkillsOptions<'markdown'>`.
 */
export interface LoadSkillsOptions<Format extends LoadSkillsFormat = 'full' | 'instructions-only'> {
  /** What each skill is sent as; see {@link LoadSkillsFormat} */
  format?: Format;
  /** Whether to activate a skill session */
  activateSession?: boolean;
  /** Policy mode for the skill session */
  policyMode?: 'strict' | 'approval' | 'permissive';
}

/**
 * What every loaded skill carries, whatever its format.
 */
interface LoadedSkillFields {
  /** Unique skill identifier */
  id: string;
  /** Display name */
  name: string;
  /** Description of what the skill does */
  description: string;
  /** Tools used by this skill with their schemas */
  tools: Array<{
    name: string;
    purpose?: string;
    available: boolean;
    inputSchema?: unknown;
    outputSchema?: unknown;
  }>;
  /** Names of tools that are available */
  availableTools: string[];
  /** Names of tools that are missing */
  missingTools: string[];
  /** Whether all required tools are available */
  isComplete: boolean;
  /** The skill rendered as markdown for a model */
  formattedContent: string;
  /** Session info if activateSession was true */
  session?: {
    activated: boolean;
    sessionId?: string;
    policyMode?: string;
    allowedTools?: string[];
  };
}

/**
 * A skill loaded with `format: 'full'` (the default) or `'instructions-only'`.
 */
export interface LoadedSkillItem extends LoadedSkillFields {
  /** Instructions for using the skill */
  instructions: string;
  /** Parameters that can be passed to the skill */
  parameters?: Array<{
    name: string;
    description?: string;
    required?: boolean;
    type?: string;
  }>;
}

/**
 * A skill loaded with `format: 'markdown'`: `formattedContent` holds its instructions and parameters.
 */
export interface LoadedSkillMarkdownItem extends LoadedSkillFields {
  instructions?: undefined;
  parameters?: undefined;
}

/**
 * Result of loading skills.
 */
export interface LoadSkillsResult<Format extends LoadSkillsFormat = 'full'> {
  /** Loaded skills */
  skills: Array<Format extends 'markdown' ? LoadedSkillMarkdownItem : LoadedSkillItem>;
  /** Summary of the load operation */
  summary: {
    totalSkills: number;
    totalTools: number;
    allToolsAvailable: boolean;
    combinedWarnings?: string[];
  };
  /** Guidance for next steps */
  nextSteps: string;
}

/**
 * Options for listing skills.
 */
export interface ListSkillsOptions {
  /** Number of skills to skip (for pagination) */
  offset?: number;
  /** Maximum number of skills to return */
  limit?: number;
  /** Filter by specific tags */
  tags?: string[];
  /** Field to sort by */
  sortBy?: 'name' | 'priority' | 'createdAt';
  /** Sort order */
  sortOrder?: 'asc' | 'desc';
  /** Include hidden skills */
  includeHidden?: boolean;
  /** Opaque cursor from a previous page's `nextCursor` (SEP-2640), in place of `offset` */
  cursor?: string;
}

/**
 * Result of listing skills.
 */
export interface ListSkillsResult {
  /** List of skills */
  skills: Array<
    {
      id: string;
      name: string;
      description: string;
      tags?: string[];
      priority?: number;
      /** Version of the bundle a skill registered at runtime came from, such as a Skilled OpenAPI bundle skill */
      bundleVersion?: string;
    } & Partial<SkillsExtensionEntry>
  >;
  /** Total number of skills matching the filter */
  total: number;
  /** Whether there are more skills beyond this page */
  hasMore: boolean;
  /** The cursor of the next page (SEP-2640), when there is one */
  nextCursor?: string;
}

// ═══════════════════════════════════════════════════════════════════════════
// Job Types
// ═══════════════════════════════════════════════════════════════════════════

export interface ListJobsOptions {
  tags?: string[];
  labels?: Record<string, string>;
}

export interface ListJobsResult {
  jobs: Array<{
    name: string;
    description?: string;
    tags?: string[];
    labels?: Record<string, string>;
    inputSchema?: Record<string, unknown>;
    outputSchema?: Record<string, unknown>;
  }>;
  count: number;
}

export interface ExecuteJobOptions {
  background?: boolean;
}

export interface JobExecutionResult {
  runId: string;
  state: string;
  result?: unknown;
  logs?: string[];
}

export interface JobStatusResult {
  runId: string;
  jobName: string;
  state: string;
  result?: unknown;
  error?: { message: string; name: string };
  logs: string[];
  startedAt: number;
  completedAt?: number;
  attempt: number;
  background: boolean;
}

// ═══════════════════════════════════════════════════════════════════════════
// Workflow Types
// ═══════════════════════════════════════════════════════════════════════════

export interface ListWorkflowsOptions {
  tags?: string[];
  labels?: Record<string, string>;
}

export interface ListWorkflowsResult {
  workflows: Array<{
    name: string;
    description?: string;
    trigger?: string;
    tags?: string[];
    steps?: Array<{ id: string; jobName: string }>;
  }>;
  count: number;
}

export interface ExecuteWorkflowOptions {
  background?: boolean;
}

export interface WorkflowExecutionResult {
  runId: string;
  state: string;
  result?: unknown;
  stepResults?: Record<string, { state: string; outputs?: unknown; error?: { message: string; name?: string } }>;
}

export interface WorkflowStatusResult extends JobStatusResult {
  workflowName: string;
  stepResults?: Record<
    string,
    {
      jobName: string;
      state: string;
      outputs?: Record<string, unknown>;
      error?: { message: string; name?: string };
      startedAt: number;
      completedAt?: number;
    }
  >;
}

// ═══════════════════════════════════════════════════════════════════════════
// Elicitation Types
// ═══════════════════════════════════════════════════════════════════════════

/**
 * An elicitation request from the server.
 */
export interface ElicitationRequest {
  /** Unique identifier for this elicitation */
  elicitId: string;
  /** Message to display to the user */
  message: string;
  /** JSON Schema for the expected response */
  requestedSchema: Record<string, unknown>;
  /** Mode of elicitation */
  mode: 'form' | 'url';
  /** Timestamp when the elicitation expires */
  expiresAt: number;
  /** The page to open, in `url` mode */
  url?: string;
}

/**
 * Response to an elicitation request.
 */
export interface ElicitationResponse {
  /** User's action */
  action: 'accept' | 'cancel' | 'decline';
  /** Content if action is 'accept' */
  content?: unknown;
}

/**
 * Handler function for elicitation requests.
 */
export type ElicitationHandler = (request: ElicitationRequest) => ElicitationResponse | Promise<ElicitationResponse>;

// ═══════════════════════════════════════════════════════════════════════════
// Completion Types
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Options for argument completion.
 */
export interface CompleteOptions {
  /** Reference to the prompt or resource */
  ref: { type: 'ref/prompt'; name: string } | { type: 'ref/resource'; uri: string };
  /** The argument to complete */
  argument: { name: string; value: string };
}

// Re-export CompleteResult from MCP SDK
export type { CompleteResult };

// ═══════════════════════════════════════════════════════════════════════════
// Logging Types
// ═══════════════════════════════════════════════════════════════════════════

/**
 * MCP logging levels per spec.
 * Re-export from MCP SDK for convenience.
 */
export type McpLogLevel = LoggingLevel;

/**
 * Client info for MCP protocol handshake.
 * Used to identify the client and detect LLM platform.
 */
export interface ClientInfo {
  /** Client name (e.g., 'openai', 'my-agent') */
  name: string;
  /** Client version */
  version: string;
}

/**
 * Session options for connection.
 */
export interface SessionOptions {
  /** Session ID (auto-generated if not provided) */
  id?: string;
  /** User information for auth context */
  user?: {
    /** User subject identifier */
    sub?: string;
    /** User display name */
    name?: string;
    /** User email */
    email?: string;
    /** Additional user claims */
    [key: string]: unknown;
  };
  /** The caller's scopes: `this.auth.scopes`, as `authContext.scopes` gives them with `create()` */
  scopes?: string[];
}

/**
 * Options for `DirectClient.callTool()`.
 */
export interface CallToolOptions {
  /** Receives the tool's `this.progress()` updates: passing it sends a progress token with the call */
  onProgress?: (progress: Progress) => void;
}

/**
 * Full connect options for generic `connect()` function.
 *
 * @example
 * ```typescript
 * const client = await connect(MyServer, {
 *   clientInfo: { name: 'my-agent', version: '1.0.0' },
 *   session: { id: 'session-123', user: { sub: 'user-1' } },
 *   authToken: 'jwt-token',
 *   capabilities: { tools: true },
 * });
 * ```
 */
export interface ConnectOptions {
  /** MCP client info for handshake (used for platform detection) */
  clientInfo?: ClientInfo;
  /** Session configuration */
  session?: SessionOptions;
  /**
   * The caller's token, verified as the HTTP transport verifies a Bearer token, per the server's `auth` mode: its
   * claims become the caller (`authInfo.user`, read by authorities through `claimsMapping`), and a token the server
   * rejects fails the connection. A token that names no caller, such as an opaque one on a public server, or any
   * token on a server without `auth` (which verifies none), is only passed to the tools.
   */
  authToken?: string;
  /** Optional client capabilities override */
  capabilities?: Partial<ClientCapabilities>;
  /**
   * Answers the tools' `this.elicit()` questions. Passing it declares the `elicitation` capability; without it (or
   * `capabilities.elicitation`) the server takes the fallback flow and `submitElicitationResult()` answers instead.
   */
  onElicitation?: ElicitationHandler;
  /**
   * Platform bindings for every request this client sends, read by the tools, resources, prompts, jobs and agents
   * it calls as `this.workerEnv` (on Cloudflare, the `env` of the Worker, Durable Object or queue consumer holding
   * the client). Replaces the server's default `workerEnv` (`create({ workerEnv })`) for this client. Kept in each
   * request's context only — never copied into `process.env`.
   */
  workerEnv?: DirectWorkerEnv;
  /** How `client.events` subscribes: a webhook receiver, a cursor store, the poll floor. */
  events?: EventsClientOptions;
}

/**
 * Simplified connect options for LLM-specific helpers.
 *
 * @example
 * ```typescript
 * const client = await connectOpenAI(MyServer, {
 *   session: { id: 'session-123' },
 *   authToken: 'jwt-token',
 * });
 * ```
 */
export interface LLMConnectOptions {
  /** Session configuration */
  session?: SessionOptions;
  /**
   * Connect to the endpoint this app has of its own (each app's with `splitByApp`, a `standalone` app's otherwise),
   * served at `<entryPath>/<app>` over HTTP, instead of the server's main endpoint.
   */
  app?: string;
  /**
   * The caller's token, verified as the HTTP transport verifies a Bearer token, per the server's `auth` mode: its
   * claims become the caller (`authInfo.user`, read by authorities through `claimsMapping`), and a token the server
   * rejects fails the connection. A token that names no caller, such as an opaque one on a public server, or any
   * token on a server without `auth` (which verifies none), is only passed to the tools.
   */
  authToken?: string;
  /** Optional client capabilities override */
  capabilities?: Partial<ClientCapabilities>;
  /**
   * Answers the tools' `this.elicit()` questions. Passing it declares the `elicitation` capability; without it (or
   * `capabilities.elicitation`) the server takes the fallback flow and `submitElicitationResult()` answers instead.
   */
  onElicitation?: ElicitationHandler;
  /** Platform bindings the called code reads as `this.workerEnv` (see {@link ConnectOptions.workerEnv}). */
  workerEnv?: DirectWorkerEnv;
}

/**
 * Connected client interface for interacting with FrontMCP servers.
 *
 * The client provides MCP operations with responses formatted for the detected LLM platform.
 * Tools are automatically formatted for OpenAI, Claude, LangChain, or Vercel AI SDK.
 *
 * @example
 * ```typescript
 * import { connectOpenAI } from '@frontmcp/sdk';
 *
 * const client = await connectOpenAI(MyServer, { authToken: 'token' });
 *
 * // Tools are already in OpenAI format
 * const tools = await client.listTools();
 *
 * // Call and get formatted result
 * const result = await client.callTool('weather', { city: 'NYC' });
 *
 * await client.close();
 * ```
 */
export interface DirectClient {
  // ─────────────────────────────────────────────────────────────────────────────
  // Tool Operations (format varies by LLM platform)
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * List all available tools, formatted for the detected LLM platform.
   *
   * Return format depends on platform:
   * - OpenAI: `[{ type: 'function', function: { name, description, parameters, strict } }]`
   * - Claude: `[{ name, description, input_schema }]`
   * - LangChain: `[{ name, description, schema }]`
   * - Vercel AI: `{ [name]: { description, parameters } }`
   * - Raw: MCP `Tool[]` format
   *
   * Every format but raw names a tool as `providerToolNamesFor()` maps it (`status-tools.get_status` becomes
   * `status-tools_get_status`), and `callTool()` takes that name back.
   */
  listTools(): Promise<FormattedTools>;

  /**
   * Call a tool and get the result, formatted for the detected LLM platform:
   * - OpenAI, LangChain: a `string`, the result's text as the tool sent it
   * - Vercel AI: one JSON value, the result's `structuredContent`, else its text parsed when it is JSON, else the text
   * - Claude: the result's `content` blocks
   * - Raw: the whole `CallToolResult`, `isError` included
   *
   * On every platform but raw, a result with `isError` rejects with `ToolCallError`, which holds it.
   *
   * @param name - Tool name, or the name `listTools()` gave the model
   * @param args - Tool arguments
   * @param options - Call options, such as `onProgress`
   */
  callTool(name: string, args?: Record<string, unknown>, options?: CallToolOptions): Promise<FormattedToolResult>;

  // ─────────────────────────────────────────────────────────────────────────────
  // Resource Operations (raw MCP format)
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * List all available resources.
   */
  listResources(): Promise<ListResourcesResult>;

  /**
   * Read a resource by URI.
   *
   * @param uri - Resource URI
   */
  readResource(uri: string): Promise<ReadResourceResult>;

  /**
   * List all available resource templates.
   */
  listResourceTemplates(): Promise<ListResourceTemplatesResult>;

  // ─────────────────────────────────────────────────────────────────────────────
  // Prompt Operations (raw MCP format)
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * List all available prompts.
   */
  listPrompts(): Promise<ListPromptsResult>;

  /**
   * Get a prompt with arguments.
   *
   * @param name - Prompt name
   * @param args - Prompt arguments
   */
  getPrompt(name: string, args?: Record<string, string>): Promise<GetPromptResult>;

  // ─────────────────────────────────────────────────────────────────────────────
  // Info
  // ─────────────────────────────────────────────────────────────────────────────

  /** Get the session ID for this connection */
  getSessionId(): string;

  /** Get the client info used for the connection */
  getClientInfo(): ClientInfo;

  /** Get the server info from the MCP handshake */
  getServerInfo(): Implementation;

  /** Get the server capabilities from the MCP handshake */
  getCapabilities(): ServerCapabilities;

  /** Get the detected LLM platform (based on clientInfo) */
  getDetectedPlatform(): LLMPlatform;

  /**
   * MCP Events: `events.list()` lists the event types, `events.subscribe(name, args)` subscribes to one and yields
   * its occurrences, by push over this in-process connection or by poll.
   */
  readonly events: EventsClient;

  // ─────────────────────────────────────────────────────────────────────────────
  // Lifecycle
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Close the connection and cleanup resources.
   */
  close(): Promise<void>;

  // ─────────────────────────────────────────────────────────────────────────────
  // Skills Operations
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Search for skills matching a query.
   *
   * @param query - Search query string
   * @param options - Search options
   * @returns Matching skills with relevance scores
   */
  searchSkills(query: string, options?: SearchSkillsOptions): Promise<SearchSkillsResult>;

  /**
   * Load one or more skills by ID.
   *
   * @param skillIds - Array of skill IDs to load
   * @param options - Load options
   * @returns Loaded skills with their content and tool info
   */
  loadSkills<Format extends LoadSkillsFormat = 'full'>(
    skillIds: string[],
    options?: LoadSkillsOptions<Format>,
  ): Promise<LoadSkillsResult<Format>>;

  /**
   * List all available skills.
   *
   * @param options - List options (pagination, filtering)
   * @returns Paginated list of skills
   */
  listSkills(options?: ListSkillsOptions): Promise<ListSkillsResult>;

  /**
   * One skill's SEP-2640 entry by its `SKILL.md` URI, listed or hidden from discovery. Throws a
   * `SkillVerificationError` when the server returns an invalid entry or another skill.
   */
  getSkill(uri: string): Promise<SkillsExtensionEntry>;

  /**
   * Read one file of a skill (`ref` relative to its directory, its `SKILL.md` by default) and check it against the
   * skill's entry: listed, with the listed size and digest, and for `SKILL.md` the entry's frontmatter. Throws a
   * `SkillVerificationError` when a check fails.
   */
  readSkill(skill: SkillsExtensionEntry, ref?: string): Promise<SkillFile>;

  /** The direct children of a skill directory (`resources/directory/read`), every page walked. */
  readDirectory(uri: string): Promise<SkillDirectoryResource[]>;

  /**
   * SEP-2640 convenience wrapper: read the well-known
   * `skill://index.json` discovery document and return the parsed entries.
   *
   * Implementations of MCP SEP-2640 (Skills Extension) expose a discovery
   * index at `skill://index.json` whose shape follows the
   * [agentskills.io discovery RFC v0.2.0]
   * (https://schemas.agentskills.io/discovery/0.2.0/schema.json). This
   * helper performs the `resources/read` call, validates the schema URI,
   * and returns the parsed `skills` array.
   *
   * Per SEP-2640 §Discovery, hosts MUST NOT treat an absent or empty
   * index as proof a server has no skills — the index is optional.
   * Returns an empty array (and warns via console) if the resource isn't
   * present rather than throwing.
   *
   * @returns Parsed list of `SkillIndexEntry` objects
   * @deprecated `skill://index.json` is removed in 2.0: use {@link listSkills}, whose entries carry each skill's
   *   `SKILL.md` URI and files.
   */
  listSep2640Skills(): Promise<Sep2640IndexEntry[]>;

  /**
   * SEP-2640 convenience wrapper: read a **text** `skill://` resource by
   * URI and return its body as a string. SEP-2640 exposes more than
   * SKILL.md — `/scripts/*` and `/assets/*` may carry binary content
   * (images, archives, native binaries) that string decoding would
   * corrupt. Use this helper only for text resources such as
   * `SKILL.md`, references, examples, JSON, YAML, and source code; for
   * arbitrary skill files, call `readResource(uri)` and inspect the
   * returned `contents[]` for `text` vs `blob`.
   *
   * @param uri - A `skill://` URI pointing at a text resource
   * @returns The raw text body
   * @throws PublicMcpError if the URI is not a `skill://` URI or the
   *   resource has no text content
   */
  readSkillTextUri(uri: string): Promise<string>;

  // ─────────────────────────────────────────────────────────────────────────────
  // Elicitation Operations
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Register a handler for elicitation requests.
   *
   * When a tool calls `this.elicit()`, the handler will be invoked with the
   * elicitation details. Return the user's response.
   *
   * @param handler - Function to handle elicitation requests
   * @returns Unsubscribe function
   */
  onElicitation(handler: ElicitationHandler): () => void;

  /**
   * Answer a question from the elicitation fallback: a tool result whose `_meta.elicitationPending` names the
   * `elicitId`. Calls the `sendElicitationResult` tool, which runs the waiting tool again with the answer.
   *
   * @param elicitId - The elicitation ID
   * @param response - The user's response
   * @returns The waiting tool's result, formatted as `callTool()` formats it
   */
  submitElicitationResult(elicitId: string, response: ElicitationResponse): Promise<FormattedToolResult>;

  // ─────────────────────────────────────────────────────────────────────────────
  // Completion Operations
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Request argument completion for a prompt or resource.
   *
   * @param options - Completion options (ref and argument)
   * @returns Completion suggestions
   */
  complete(options: CompleteOptions): Promise<CompleteResult>;

  // ─────────────────────────────────────────────────────────────────────────────
  // Resource Subscription Operations
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Subscribe to updates for a resource.
   *
   * @param uri - Resource URI to subscribe to
   */
  subscribeResource(uri: string): Promise<void>;

  /**
   * Unsubscribe from updates for a resource.
   *
   * @param uri - Resource URI to unsubscribe from
   */
  unsubscribeResource(uri: string): Promise<void>;

  /**
   * Register a handler for resource update notifications.
   *
   * @param handler - Function called when a subscribed resource is updated
   * @returns Unsubscribe function
   */
  onResourceUpdated(handler: (uri: string) => void): () => void;

  /**
   * Register a handler for generic notifications.
   *
   * @param handler - Function called when any notification is received
   * @returns Unsubscribe function
   */
  onNotification(handler: (notification: { method: string; params?: unknown }) => void): () => void;

  // ─────────────────────────────────────────────────────────────────────────────
  // Logging Operations
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Set the logging level for the server.
   *
   * @param level - The logging level
   */
  setLogLevel(level: McpLogLevel): Promise<void>;

  // ─────────────────────────────────────────────────────────────────────────────
  // Job Operations
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * List all available jobs.
   *
   * @param options - Optional filter options (tags, labels)
   * @returns List of job definitions with count; none on a server without jobs
   */
  listJobs(options?: ListJobsOptions): Promise<ListJobsResult>;

  /**
   * Execute a job by name.
   *
   * @param name - Job name
   * @param input - Job input arguments
   * @param options - Execution options (background mode)
   * @returns Execution result with runId and state
   */
  executeJob(name: string, input?: Record<string, unknown>, options?: ExecuteJobOptions): Promise<JobExecutionResult>;

  /**
   * Get the status of a job run.
   *
   * @param runId - The run ID returned from executeJob
   * @returns Job status with state, result, logs, etc.
   */
  getJobStatus(runId: string): Promise<JobStatusResult>;

  // ─────────────────────────────────────────────────────────────────────────────
  // Workflow Operations
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * List all available workflows.
   *
   * @param options - Optional filter options (tags, labels)
   * @returns List of workflow definitions with count; none on a server without workflows
   */
  listWorkflows(options?: ListWorkflowsOptions): Promise<ListWorkflowsResult>;

  /**
   * Execute a workflow by name.
   *
   * @param name - Workflow name
   * @param input - Workflow input arguments
   * @param options - Execution options (background mode)
   * @returns Execution result with runId and state
   */
  executeWorkflow(
    name: string,
    input?: Record<string, unknown>,
    options?: ExecuteWorkflowOptions,
  ): Promise<WorkflowExecutionResult>;

  /**
   * Get the status of a workflow run.
   *
   * @param runId - The run ID returned from executeWorkflow
   * @returns Workflow status with state, step results, etc.
   */
  getWorkflowStatus(runId: string): Promise<WorkflowStatusResult>;

  // ─────────────────────────────────────────────────────────────────────────────
  // Build-Time Asset Collection
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Collect file assets referenced by skills (for build tooling).
   *
   * Used during `frontmcp build -t cli` to discover which content files
   * (instruction .md files, reference/example directories) need to be
   * copied to the dist folder.
   *
   * @returns Manifest of skill asset entries with resolved absolute paths
   */
  collectSkillAssets(): Promise<SkillAssetManifest>;
}

/**
 * A single skill's file assets for build-time collection.
 */
export interface SkillAssetEntry {
  skillName: string;
  /** Resolved base directory for relative path resolution */
  baseDir?: string;
  /** Absolute path to instructions file (if file-based) */
  instructionFile?: string;
  /** Instruction text for inline and URL-sourced skills, which have no file to copy */
  instructionContent?: string;
  /** Absolute paths to resource directories */
  resources?: {
    references?: string;
    examples?: string;
    scripts?: string;
    assets?: string;
  };
  /**
   * Skill description from `@Skill({ description })`. Forwarded so build
   * tooling can compose a SKILL.md frontmatter block when the source file
   * has no frontmatter of its own.
   */
  description?: string;
  /** Skill tags from `@Skill({ tags })`. */
  tags?: string[];
  /** Skill license from `@Skill({ license })`. */
  license?: string;
  /**
   * The bundle version of a skill a plugin registered at runtime from a bundle, such as a Skilled OpenAPI skill.
   * Such a skill comes from the running server, not from files a build copies.
   */
  bundleVersion?: string;
}

/**
 * Manifest of all skill file assets, collected at build time.
 */
export interface SkillAssetManifest {
  entries: SkillAssetEntry[];
}
