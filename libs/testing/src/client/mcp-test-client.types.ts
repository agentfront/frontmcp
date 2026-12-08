/**
 * @file mcp-test-client.types.ts
 * @description Type definitions for the MCP Test Client
 */

import type {
  CallToolResult,
  DiscoverResult,
  GetPromptResult,
  Implementation,
  InitializeResult,
  ListPromptsResult,
  ListResourcesResult,
  ListResourceTemplatesResult,
  ListToolsResult,
  LoggingLevel,
  Prompt,
  ReadResourceResult,
  Resource,
  ResourceTemplate,
  Tool,
} from '@frontmcp/protocol';
import type { EventsClientOptions } from '@frontmcp/sdk';

import type { TestPlatformType } from '../platform/platform-types';

// ═══════════════════════════════════════════════════════════════════
// JSON-RPC TYPES (simplified for testing)
// ═══════════════════════════════════════════════════════════════════

/**
 * Simplified JSON-RPC request type for testing
 */
export interface JSONRPCRequest {
  jsonrpc: '2.0';
  id?: string | number;
  method: string;
  params?: Record<string, unknown>;
}

/**
 * Simplified JSON-RPC response type for testing
 */
export interface JSONRPCResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

// ═══════════════════════════════════════════════════════════════════
// TRANSPORT TYPES
// ═══════════════════════════════════════════════════════════════════

export type TestTransportType = 'sse' | 'streamable-http';

export type TransportState = 'disconnected' | 'connecting' | 'connected' | 'error';

// ═══════════════════════════════════════════════════════════════════
// AUTH TYPES
// ═══════════════════════════════════════════════════════════════════

export interface TestAuthConfig {
  /** Bearer token for authentication */
  token?: string;
  /** Additional headers to include in requests */
  headers?: Record<string, string>;
}

/**
 * Client information sent during MCP initialization.
 * Re-exported from MCP SDK's Implementation type.
 * Also used for User-Agent header to enable platform detection.
 *
 * Includes: name, version, title?, description?, icons?
 */
export type ClientInfo = Implementation;

// ═══════════════════════════════════════════════════════════════════
// CLIENT CAPABILITIES
// ═══════════════════════════════════════════════════════════════════

/**
 * MCP Apps extension key used for ext-apps platform detection.
 * When a client sends this capability, the server detects it as an ext-apps client.
 */
export const MCP_APPS_EXTENSION_KEY = 'io.modelcontextprotocol/ui' as const;

/**
 * MCP Apps extension capability configuration.
 */
export interface McpAppsExtension {
  /** Supported MIME types (e.g., ['text/html;profile=mcp-app']) */
  mimeTypes?: string[];
}

/**
 * Experimental capabilities for MCP clients.
 */
export interface ExperimentalCapabilities {
  /** MCP Apps (ext-apps) extension capability */
  [MCP_APPS_EXTENSION_KEY]?: McpAppsExtension;
  /** Other experimental capabilities */
  [key: string]: unknown;
}

/**
 * Form elicitation capability options.
 */
export interface FormElicitationCapability {
  /** Whether to apply default values from the schema */
  applyDefaults?: boolean;
}

/**
 * Elicitation capabilities for interactive user input.
 * Enables servers to request user input during tool execution.
 * Note: MCP SDK expects form/url to be objects, not booleans.
 */
export interface ElicitationCapabilities {
  /** Support for form-based elicitation (inline forms) - use empty object {} to enable */
  form?: FormElicitationCapability | Record<string, unknown>;
  /** Support for URL-based elicitation (external forms) - use empty object {} to enable */
  url?: Record<string, unknown>;
}

/**
 * Client capabilities sent during MCP initialization.
 * These capabilities enable platform-specific detection and features.
 */
export interface TestClientCapabilities {
  /** Sampling capabilities */
  sampling?: Record<string, unknown>;
  /** Elicitation capabilities for interactive user input */
  elicitation?: ElicitationCapabilities;
  /** Experimental capabilities including MCP Apps extension */
  experimental?: ExperimentalCapabilities;
}

// ═══════════════════════════════════════════════════════════════════
// CLIENT CONFIG
// ═══════════════════════════════════════════════════════════════════

export interface McpTestClientConfig {
  /** Base URL of the MCP server (its root, not the MCP endpoint). */
  baseUrl: string;
  /** How `client.events` subscribes: a webhook receiver, a cursor store, the poll floor. */
  events?: EventsClientOptions;
  /**
   * The server's `http.entryPath` — where MCP itself is mounted (`/mcp`, …).
   * Defaults to the server root. Applied to the MCP endpoint only; OAuth and
   * discovery endpoints stay at the root, which is where the server mounts
   * them (issue #543).
   */
  entryPath?: string;
  /** Transport type to use (default: 'streamable-http') */
  transport?: TestTransportType;
  /** Authentication configuration */
  auth?: TestAuthConfig;
  /**
   * Enable public mode: the client does not request an anonymous token.
   * An Authorization header is still sent for a token given explicitly (`auth.token`, `auth.headers`);
   * without one, requests carry no Authorization header.
   * Use this for testing public/unauthenticated endpoints in CI/CD pipelines.
   */
  publicMode?: boolean;
  /** Request timeout in milliseconds (default: 30000) */
  timeout?: number;
  /** Enable debug logging (default: false) */
  debug?: boolean;
  /**
   * The MCP protocol version the client speaks (default: '2025-06-18'). Up to '2025-11-25' it opens a
   * session with `initialize`. '2026-07-28' is stateless: `connect()` sends `server/discover`, and every
   * request carries the version, client info, capabilities and log level in its `_meta`, with the
   * `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name` and `Mcp-Param-*` headers. It needs the
   * 'streamable-http' transport.
   */
  protocolVersion?: string;
  /**
   * The level of the log messages (`notifications/message`) the client asks the server for
   * (default: 'debug', every message). Sent with `logging/setLevel` after `initialize`, when the server
   * has the logging capability, or in each request's `_meta` on 2026-07-28. `false` asks for none.
   */
  mcpLogLevel?: LoggingLevel | false;
  /** Client info to send during initialization and for platform detection */
  clientInfo?: ClientInfo;
  /**
   * Client capabilities sent during MCP initialization.
   * Use this to enable platform-specific detection via capability extensions.
   *
   * Example for ext-apps:
   * ```typescript
   * capabilities: {
   *   experimental: {
   *     'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] }
   *   }
   * }
   * ```
   */
  capabilities?: TestClientCapabilities;
  /**
   * Platform type for testing platform-specific meta keys.
   * When set, automatically configures clientInfo and capabilities for platform detection.
   *
   * Platform-specific behavior:
   * - `openai`: Uses openai/* meta keys
   * - `ext-apps`: Uses ui/* meta keys per SEP-1865, sets io.modelcontextprotocol/ui capability
   * - Others: Uses frontmcp/* + ui/* keys for compatibility
   */
  platform?: TestPlatformType;
  /**
   * Query parameters to append to the connection URL.
   * Useful for testing mode switches like `?mode=skills_only`.
   *
   * Example:
   * ```typescript
   * queryParams: { mode: 'skills_only' }
   * ```
   */
  queryParams?: Record<string, string>;
  /**
   * The origins, besides the MCP server's own, that `tools.callWithFiles()`, `files.upload()` and `files.download()`
   * may send to or read from. A file target is named by the server under test: leave this unset only when you trust
   * that server, since the client then sends fixture bytes to, and returns responses from, any URL it names.
   */
  fileTargetOrigins?: string[];
}

// ═══════════════════════════════════════════════════════════════════
// RESPONSE TYPES
// ═══════════════════════════════════════════════════════════════════

export interface McpResponse<T> {
  /** Whether the request succeeded */
  success: boolean;
  /** Response data (if successful) */
  data?: T;
  /** Error information (if failed) */
  error?: McpErrorInfo;
  /** Request duration in milliseconds */
  durationMs: number;
  /** Request ID used for this request */
  requestId: string | number;
}

export interface McpErrorInfo {
  /** JSON-RPC error code */
  code: number;
  /** Error message */
  message: string;
  /** Additional error data */
  data?: unknown;
}

// ═══════════════════════════════════════════════════════════════════
// TOOL RESULT WRAPPER
// ═══════════════════════════════════════════════════════════════════

export interface ToolResultWrapper {
  /** Raw CallToolResult from MCP */
  raw: CallToolResult;
  /** Whether the tool call was successful (no isError flag) */
  isSuccess: boolean;
  /** Whether the tool call failed */
  isError: boolean;
  /** Error information if failed */
  error?: McpErrorInfo;
  /** Duration of the tool call in ms */
  durationMs: number;
  /**
   * Parse tool output as JSON
   *
   * For Tool UI responses: returns structuredContent (the typed output)
   * For regular responses: parses text content as JSON
   */
  json<T = unknown>(): T;
  /** The first text content; for a call answered with a JSON-RPC error (an unknown tool), the error's message */
  text(): string | undefined;
  /** Whether the result has text content, or is a JSON-RPC error with a message */
  hasTextContent(): boolean;
  /** Check if response has image content */
  hasImageContent(): boolean;
  /** Check if response has resource content */
  hasResourceContent(): boolean;
  /**
   * Whether the call comes with a widget: the result carries the page (`_meta['ui/html']`), or the
   * tool's `tools/list` entry names a widget resource (`_meta.ui.resourceUri`) that the host loads
   * and hands this result. An error result has none.
   *
   * Since 2.0 it reads the tool's `tools/list` entry, listing the tools once per connection when the
   * test has not, instead of the removed `_meta['ui/component']` (BC2-043). So a widget served from
   * its resource (`'static'`, `'direct-url'`, `'custom-url'`, and `'auto'` for ChatGPT) counts, for
   * every client the tool is listed to. Whether a host renders it is up to the host: check
   * `_meta['ui/html']` or `structuredContent` for what a call carried.
   */
  hasToolUI(): boolean;
}

// ═══════════════════════════════════════════════════════════════════
// RESOURCE CONTENT WRAPPER
// ═══════════════════════════════════════════════════════════════════

export interface ResourceContentWrapper {
  /** Raw ReadResourceResult from MCP */
  raw: ReadResourceResult;
  /** Whether the read was successful */
  isSuccess: boolean;
  /** Whether the read failed */
  isError: boolean;
  /** Error information if failed */
  error?: McpErrorInfo;
  /** Duration in ms */
  durationMs: number;
  /** Parse text content as JSON */
  json<T = unknown>(): T;
  /** Get text content */
  text(): string | undefined;
  /** Get MIME type */
  mimeType(): string | undefined;
  /** Check if has specific MIME type */
  hasMimeType(type: string): boolean;
}

// ═══════════════════════════════════════════════════════════════════
// PROMPT RESULT WRAPPER
// ═══════════════════════════════════════════════════════════════════

export interface PromptResultWrapper {
  /** Raw GetPromptResult from MCP */
  raw: GetPromptResult;
  /** Whether the get was successful */
  isSuccess: boolean;
  /** Whether the get failed */
  isError: boolean;
  /** Error information if failed */
  error?: McpErrorInfo;
  /** Duration in ms */
  durationMs: number;
  /** Messages in the prompt */
  messages: GetPromptResult['messages'];
  /** Description from prompt result */
  description?: string;
}

// ═══════════════════════════════════════════════════════════════════
// LOGGING TYPES
// ═══════════════════════════════════════════════════════════════════

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  /** Log level */
  level: LogLevel;
  /** Log message */
  message: string;
  /** Timestamp */
  timestamp: Date;
  /** Additional data */
  data?: unknown;
}

export interface RequestTrace {
  /** Request that was sent */
  request: {
    method: string;
    params?: unknown;
    id: string | number;
  };
  /** Response that was received */
  response: {
    result?: unknown;
    error?: McpErrorInfo;
  };
  /** Duration in milliseconds */
  durationMs: number;
  /** Timestamp of the request */
  timestamp: Date;
}

// ═══════════════════════════════════════════════════════════════════
// NOTIFICATION TYPES
// ═══════════════════════════════════════════════════════════════════

export interface NotificationEntry {
  /** Notification method */
  method: string;
  /** Notification params */
  params?: unknown;
  /** Timestamp received */
  timestamp: Date;
}

export interface ToolCallOptions {
  /**
   * Sent as `_meta.progressToken`. Defaults to a generated token while
   * `notifications.collectProgress()` is active, so the server streams progress.
   */
  progressToken?: string | number;
  /** Sent as `_meta['frontmcp/idempotency-key']`: an `idempotent` tool replays its result for a repeated key. */
  idempotencyKey?: string;
  /** More request `_meta` fields to send with the call. */
  meta?: Record<string, unknown>;
  /** Sent as `params.requestState`: the retry of a call the server answered `upload_required` (the files extension). */
  requestState?: string;
}

export interface ProgressUpdate {
  /** Progress value (0-100 or custom) */
  progress: number;
  /** Total value */
  total?: number;
  /** The update's message, when the server sent one */
  message?: string;
  /** Progress token */
  progressToken?: string | number;
  /** Timestamp */
  timestamp: Date;
}

// ═══════════════════════════════════════════════════════════════════
// SESSION TYPES
// ═══════════════════════════════════════════════════════════════════

export interface SessionInfo {
  /** Session ID */
  id: string;
  /** When the session was created */
  createdAt: Date;
  /** When the last request was made */
  lastActivityAt: Date;
  /** Number of requests made in this session */
  requestCount: number;
}

// ═══════════════════════════════════════════════════════════════════
// AUTH STATE
// ═══════════════════════════════════════════════════════════════════

export interface AuthState {
  /** Whether the user is anonymous (no token) */
  isAnonymous: boolean;
  /** Current token (if any) */
  token?: string;
  /** Scopes from the token */
  scopes: string[];
  /** User information from token */
  user?: {
    sub: string;
    email?: string;
    name?: string;
  };
}

// ═══════════════════════════════════════════════════════════════════
// ELICITATION TYPES
// ═══════════════════════════════════════════════════════════════════

/**
 * Elicitation request from server to client.
 * Sent when a tool needs interactive user input during execution.
 */
export interface ElicitationCreateRequest {
  /** Mode of elicitation: 'form' for structured input, 'url' for redirect */
  mode: 'form' | 'url';
  /** Message to display to the user */
  message: string;
  /** JSON Schema for the expected response (form mode) */
  requestedSchema?: Record<string, unknown>;
  /** URL for out-of-band interaction (url mode) */
  url?: string;
  /** Unique identifier for tracking (url mode) */
  elicitationId?: string;
}

/**
 * Response from client to elicitation request.
 */
export interface ElicitResponse {
  /** User's action: 'accept' (submitted), 'cancel', or 'decline' */
  action: 'accept' | 'cancel' | 'decline';
  /** Content submitted by user (only when action is 'accept') */
  content?: Record<string, unknown>;
}

/**
 * Handler function for elicitation requests.
 * Called when the server requests interactive input during tool execution.
 */
export type ElicitationHandler = (request: ElicitationCreateRequest) => Promise<ElicitResponse> | ElicitResponse;

// ═══════════════════════════════════════════════════════════════════
// RE-EXPORTS FROM MCP SDK
// ═══════════════════════════════════════════════════════════════════

export type {
  DiscoverResult,
  InitializeResult,
  ListToolsResult,
  CallToolResult,
  ListResourcesResult,
  ReadResourceResult,
  ListResourceTemplatesResult,
  ListPromptsResult,
  GetPromptResult,
  Tool,
  Resource,
  ResourceTemplate,
  Prompt,
};
