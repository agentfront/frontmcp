/**
 * @file mcp-client.types.ts
 * @description Types for MCP client connections to remote servers
 */

import type { JWK, SignClientAssertion, TokenEndpointAuthMethod } from '@frontmcp/auth';
import {
  type AuthInfo,
  type CallToolRequest,
  type CallToolResult,
  type GetPromptRequest,
  type GetPromptResult,
  type ListPromptsRequest,
  type ListPromptsResult,
  type ListResourcesRequest,
  type ListResourcesResult,
  type ListResourceTemplatesRequest,
  type ListResourceTemplatesResult,
  type ListToolsRequest,
  type ListToolsResult,
  type Prompt,
  type ReadResourceRequest,
  type ReadResourceResult,
  type RequestOptions,
  type Resource,
  type ResourceTemplate,
  type ServerCapabilities,
  type Tool,
  type Transport,
} from '@frontmcp/protocol';

import type { RemoteEnterpriseAuthConfig, RemoteWagAuthConfig } from '../common/metadata/app.metadata';
import type { RemoteClientOptions, RemoteInputCall } from '../common/metadata/remote-client.metadata';
import type { SignInProofs } from './provider-sign-in-proofs';
import type { RemoteRequestScopes } from './remote-request-headers';

// ═══════════════════════════════════════════════════════════════════
// CONNECTION TYPES
// ═══════════════════════════════════════════════════════════════════

/**
 * Connection status for a remote MCP server
 */
export type McpConnectionStatus = 'connecting' | 'connected' | 'disconnected' | 'error';

/**
 * The MCP client of a remote connection: the requests FrontMCP sends a remote server through it.
 *
 * Declared here rather than as the `Client` of `@frontmcp/protocol/client`, whose types come from
 * `@modelcontextprotocol/client`, an optional peer (BC2-163): the SDK's types resolve without it. That `Client` is one;
 * so is the client of a protocol 2026-07-28 remote, which has no session and implements these methods alone.
 */
export interface McpRemoteClient {
  listTools(params?: ListToolsRequest['params'], options?: RequestOptions): Promise<ListToolsResult>;
  /** The result of `tools/call`; FrontMCP reads it as a {@link CallToolResult}. */
  callTool(params: CallToolRequest['params'], options?: McpRemoteCallOptions): Promise<unknown>;
  listResources(params?: ListResourcesRequest['params'], options?: RequestOptions): Promise<ListResourcesResult>;
  readResource(params: ReadResourceRequest['params'], options?: McpRemoteCallOptions): Promise<ReadResourceResult>;
  listResourceTemplates(
    params?: ListResourceTemplatesRequest['params'],
    options?: RequestOptions,
  ): Promise<ListResourceTemplatesResult>;
  listPrompts(params?: ListPromptsRequest['params'], options?: RequestOptions): Promise<ListPromptsResult>;
  getPrompt(params: GetPromptRequest['params'], options?: McpRemoteCallOptions): Promise<GetPromptResult>;
  getServerCapabilities(): ServerCapabilities | undefined;
  close(): Promise<void>;
}

/** How one request to a remote is made. The last two are for a protocol 2026-07-28 remote. */
export interface McpRemoteCallOptions {
  /** Ends the call, and asks the remote to stop its task. */
  signal?: AbortSignal;
  /** For whom the remote's questions are answered. */
  call?: RemoteInputCall;
  /** Called when the call starts to wait for a task or for an answer, which takes longer than a request. */
  onLongWait?: () => void;
}

/**
 * Represents an active connection to a remote MCP server
 */
export interface McpClientConnection {
  /** The MCP client of the connection */
  client: McpRemoteClient;
  /**
   * The transport used for communication.
   *
   * Absent for protocol 2026-07-28 connections: that revision is stateless, so
   * the adapter issues an independent HTTP request per call and there is no
   * long-lived transport object to hold.
   */
  transport?: Transport;
  /** Session ID assigned by the remote server (if any) */
  sessionId?: string;
  /** Current connection status */
  status: McpConnectionStatus;
  /** Last error if status is 'error' */
  lastError?: Error;
  /** Server capabilities reported during initialization */
  capabilities?: ServerCapabilities;
  /** Timestamp of last successful communication */
  lastHeartbeat?: Date;
  /** Timestamp when connection was established */
  connectedAt?: Date;
  /** @internal The headers of the calls running on this connection, which its transport's requests carry. */
  requestScopes: RemoteRequestScopes;
}

/**
 * Summary of connection status for external consumers
 */
export interface McpConnectionInfo {
  appId: string;
  status: McpConnectionStatus;
  sessionId?: string;
  connectedAt?: Date;
  lastHeartbeat?: Date;
  capabilities?: ServerCapabilities;
  error?: string;
}

// ═══════════════════════════════════════════════════════════════════
// TRANSPORT TYPES
// ═══════════════════════════════════════════════════════════════════

/**
 * Supported transport types for remote MCP connections
 */
export type McpTransportType = 'http' | 'sse' | 'worker' | 'npm' | 'esm';

/**
 * Options for HTTP-based transports (Streamable HTTP and SSE)
 */
export interface McpHttpTransportOptions {
  /** Request timeout in milliseconds (default: 30000) */
  timeout?: number;
  /** Number of retry attempts for failed requests (default: 3) */
  retryAttempts?: number;
  /** Delay between retries in milliseconds (default: 1000) */
  retryDelayMs?: number;
  /** The most entries one list of the remote may hold (default: 10,000) */
  maxListEntries?: number;
  /** The most bytes one list of the remote may hold (default: 16 MiB) */
  maxListBytes?: number;
  /** Whether to fallback to SSE if Streamable HTTP fails (default: true) */
  fallbackToSSE?: boolean;
  /** Additional headers to include in all requests */
  headers?: Record<string, string>;
  /**
   * Which MCP revision to speak to this remote.
   *
   * - omitted / `'legacy'` — the session + `initialize` transports (default, and
   *   what every existing deployment keeps doing).
   * - `'2026-07-28'` — the stateless revision, via FrontMCP's own client.
   * - `'auto'` — probe `server/discover` first and fall back to legacy when the
   *   remote does not answer it, per the spec's backward-compatibility guidance.
   */
  protocolVersion?: 'legacy' | '2026-07-28' | 'auto';
}

/**
 * Options for Worker subprocess transport
 */
export interface McpWorkerTransportOptions {
  /** Path to the worker script */
  workerPath: string;
  /** Environment variables for the worker process */
  env?: Record<string, string>;
  /** Working directory for the worker process */
  cwd?: string;
  /** Timeout for worker startup in milliseconds (default: 10000) */
  startupTimeout?: number;
}

/**
 * Options for ESM/NPM dynamic import transport
 */
export interface McpEsmTransportOptions {
  /** Package name or URL (e.g., '@frontmcp/slack-mcp@latest' or 'https://esm.sh/...') */
  packageUrl: string;
  /** Import map for module resolution */
  importMap?: Record<string, string>;
}

/**
 * Union of all transport options
 */
export type McpTransportOptions = McpHttpTransportOptions | McpWorkerTransportOptions | McpEsmTransportOptions;

// ═══════════════════════════════════════════════════════════════════
// AUTH TYPES
// ═══════════════════════════════════════════════════════════════════

/**
 * Static credentials for remote server authentication
 */
export interface McpStaticCredentials {
  type: 'bearer' | 'basic' | 'apiKey';
  value: string;
  /** Header name for apiKey type (default: 'X-API-Key') */
  headerName?: string;
}

/**
 * Authentication configuration for remote MCP connections
 */
export type McpRemoteAuthConfig =
  | {
      /** Use static credentials */
      mode: 'static';
      credentials: McpStaticCredentials;
    }
  | {
      /** Forward gateway user's token to remote server */
      mode: 'forward';
      /** Specific claim to extract from token (default: entire token) */
      tokenClaim?: string;
      /** Header name to use (default: 'Authorization') */
      headerName?: string;
      /** Upstream sessions kept open, one per caller; the least recently used is closed past it (default: 100) */
      maxSessions?: number;
    }
  | {
      /** Map gateway auth info to remote credentials */
      mode: 'mapped';
      mapper: (authInfo: AuthInfo | undefined) => McpStaticCredentials | Promise<McpStaticCredentials>;
      /** Upstream sessions kept open, one per caller; the least recently used is closed past it (default: 100) */
      maxSessions?: number;
    }
  | {
      /**
       * OAuth 2.0 client credentials: every request carries an access token from the remote's authorization
       * server, renewed before it expires and when the remote answers 401. Without `clientId`, nothing is sent.
       */
      mode: 'oauth';
      /** OAuth client id at the remote's authorization server */
      clientId?: string;
      /** OAuth client secret; a `clientId` needs this or `clientKey` */
      clientSecret?: string;
      /** The client's private key, which signs a new assertion for each token request (`private_key_jwt`) */
      clientKey?: JWK;
      /** Signs those assertions with a key FrontMCP never sees, instead of `clientKey` */
      signClientAssertion?: SignClientAssertion;
      /** How the client authenticates; default: what its credential and the server's metadata have in common */
      tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
      /** Space-separated scopes to ask for */
      scope?: string;
      /** Token endpoint; default: the one the remote's authorization server publishes */
      tokenUrl?: string;
      /** The authorization server the client credentials are for, whose published token endpoint is used */
      issuer?: string;
    }
  | RemoteWagAuthConfig
  | RemoteEnterpriseAuthConfig;

/**
 * Resolved authentication context for a remote call
 */
export interface McpRemoteAuthContext {
  /** Gateway auth info (if available) - may be partial if not fully authenticated */
  authInfo?: Partial<AuthInfo>;
  /** Resolved headers to send to remote server */
  headers?: Record<string, string>;
}

// ═══════════════════════════════════════════════════════════════════
// CAPABILITY TYPES
// ═══════════════════════════════════════════════════════════════════

/**
 * Cached capabilities from a remote server
 */
export interface McpRemoteCapabilities {
  /** Tools available on the remote server */
  tools: Tool[];
  /** Resources available on the remote server */
  resources: Resource[];
  /** Resource templates available on the remote server */
  resourceTemplates: ResourceTemplate[];
  /** Prompts available on the remote server */
  prompts: Prompt[];
  /** Timestamp when capabilities were last fetched */
  fetchedAt: Date;
}

/**
 * Event emitted when remote capabilities change
 */
export interface McpCapabilityChangeEvent {
  appId: string;
  kind: 'tools' | 'resources' | 'prompts' | 'all';
  previousCount: number;
  newCount: number;
  timestamp: Date;
}

// ═══════════════════════════════════════════════════════════════════
// SERVICE TYPES
// ═══════════════════════════════════════════════════════════════════

/**
 * Retry options for self-healing
 */
export interface McpRetryOptions {
  /** Maximum number of retry attempts (default: 3) */
  maxAttempts?: number;
  /** Initial delay in milliseconds (default: 1000) */
  initialDelayMs?: number;
  /** Maximum delay in milliseconds (default: 10000) */
  maxDelayMs?: number;
  /** Backoff multiplier (default: 2) */
  backoffMultiplier?: number;
  /** Jitter factor 0-1 to randomize delays (default: 0.1) */
  jitterFactor?: number;
}

/**
 * Circuit breaker options
 */
export interface McpCircuitBreakerOptions {
  /** Number of failures before opening circuit (default: 5) */
  failureThreshold?: number;
  /** Time in ms before attempting to close circuit (default: 30000) */
  resetTimeoutMs?: number;
  /** Number of successful calls in half-open to close circuit (default: 2) */
  successThreshold?: number;
  /** Time window in ms for counting failures (default: 60000) */
  failureWindowMs?: number;
}

/**
 * Health check options
 */
export interface McpHealthCheckOptions {
  /** Interval between health checks in ms (default: 30000) */
  intervalMs?: number;
  /** Timeout for health check in ms (default: 5000) */
  timeoutMs?: number;
  /** Number of failures before marking unhealthy (default: 3) */
  unhealthyThreshold?: number;
  /** Number of successes before marking healthy (default: 2) */
  healthyThreshold?: number;
}

/**
 * Configuration for the MCP client service
 */
export interface McpClientServiceOptions {
  /** Interval for capability refresh in ms, for a connection whose request sets no `refreshInterval` (0 = no refresh, default: 0) */
  capabilityRefreshInterval?: number;
  /** Client name reported to remote servers (default: 'frontmcp-gateway') */
  clientName?: string;
  /** Client version reported to remote servers (default: '1.0.0') */
  clientVersion?: string;
  /** Enable debug logging */
  debug?: boolean;

  // ═══════════════════════════════════════════════════════════════════
  // RESILIENCE OPTIONS
  // ═══════════════════════════════════════════════════════════════════

  /** Enable retry with exponential backoff for transient failures (default: true) */
  enableRetry?: boolean;
  /** Retry configuration options */
  retryOptions?: McpRetryOptions;

  /** Enable circuit breaker to prevent cascading failures (default: true) */
  enableCircuitBreaker?: boolean;
  /** Circuit breaker configuration options */
  circuitBreakerOptions?: McpCircuitBreakerOptions;

  /** Enable health checking for proactive monitoring (default: true) */
  enableHealthCheck?: boolean;
  /** Health check configuration options */
  healthCheckOptions?: McpHealthCheckOptions;

  /** Enable automatic reconnection on connection failures (default: true) */
  enableAutoReconnect?: boolean;
  /** Base delay between auto-reconnect attempts in ms (default: 5000) */
  autoReconnectDelayMs?: number;
  /**
   * Number of auto-reconnect attempts after which the delay no longer doubles (default: 3). A remote that stays away is
   * tried again at that delay; `0` turns auto-reconnect off.
   */
  maxAutoReconnectAttempts?: number;
}

/**
 * Request to connect to a remote MCP server
 */
export interface McpConnectRequest {
  /** Unique identifier for this remote app */
  appId: string;
  /** Display name for the remote app */
  name: string;
  /** Transport type to use */
  transportType: McpTransportType;
  /** URL or path for the remote server */
  url: string;
  /** Transport-specific options */
  transportOptions?: McpTransportOptions;
  /** Authentication configuration */
  auth?: McpRemoteAuthConfig;
  /** What this server does as the client of the remote */
  client?: RemoteClientOptions;
  /** Namespace prefix for tool names (default: appId) */
  namespace?: string;
  /** Interval in ms to re-list the remote's capabilities (0 = never; default: the service's `capabilityRefreshInterval`) */
  refreshInterval?: number;
  /** @internal The sign-ins that `remoteAuth: { mode: 'enterprise' }` exchanges, unless it has a `subjectToken`. */
  signInProofs?: SignInProofs;
}

/**
 * Result of a tool call to a remote server
 */
export interface McpRemoteCallToolResult {
  /** The raw result from the remote server */
  result: CallToolResult;
  /** Duration of the call in milliseconds */
  durationMs: number;
  /** Whether the call was successful */
  success: boolean;
  /** Error if the call failed */
  error?: Error;
}

/**
 * Result of a resource read from a remote server
 */
export interface McpRemoteReadResourceResult {
  /** The raw result from the remote server */
  result: ReadResourceResult;
  /** Duration of the call in milliseconds */
  durationMs: number;
  /** Whether the call was successful */
  success: boolean;
  /** Error if the call failed */
  error?: Error;
}

/**
 * Result of a prompt get from a remote server
 */
export interface McpRemoteGetPromptResult {
  /** The raw result from the remote server */
  result: GetPromptResult;
  /** Duration of the call in milliseconds */
  durationMs: number;
  /** Whether the call was successful */
  success: boolean;
  /** Error if the call failed */
  error?: Error;
}

// ═══════════════════════════════════════════════════════════════════
// CALLBACK TYPES
// ═══════════════════════════════════════════════════════════════════

/**
 * Callback for capability change notifications
 */
export type McpCapabilityChangeCallback = (event: McpCapabilityChangeEvent) => void;

/**
 * Callback for connection status changes
 */
export type McpConnectionChangeCallback = (appId: string, status: McpConnectionStatus, error?: Error) => void;

/**
 * Unsubscribe function returned by event subscriptions
 */
export type McpUnsubscribeFn = () => void;
