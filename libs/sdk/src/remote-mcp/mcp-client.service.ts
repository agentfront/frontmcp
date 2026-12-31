/**
 * @file mcp-client.service.ts
 * @description Service for managing connections to remote MCP servers
 */

import { decodeJwtPayloadSafe } from '@frontmcp/auth/schemas';
import {
  type AuthInfo,
  type CallToolResult,
  type GetPromptResult,
  type Prompt,
  type ReadResourceResult,
  type Resource,
  type ResourceTemplate,
  type Tool,
  type Transport,
} from '@frontmcp/protocol';
import { shownAddress, startSharedWork } from '@frontmcp/utils';

import { loadProtocolClient, type ProtocolClientModule } from '#protocol-client';

import { type FrontMcpLogger } from '../common';
import { listAllPages } from '../common/utils/list-all-pages.utils';
import { InternalMcpError } from '../errors/mcp.error';
import {
  callFailureText,
  RemoteAuthError,
  RemoteCapabilityDiscoveryError,
  RemoteConnectionError,
  remoteFailureText,
  RemoteNotConnectedError,
  RemotePromptGetError,
  RemotePromptNotFoundError,
  RemoteResourceNotFoundError,
  RemoteResourceReadError,
  RemoteTimeoutError,
  RemoteToolExecutionError,
  RemoteToolNotFoundError,
} from '../errors/remote.errors';
import {
  MethodNotImplementedError,
  TransportNotConnectedError,
  UnsupportedTransportTypeError,
} from '../errors/transport.errors';
import { answerValidator } from '../schema/answer-validator';
import { withAnswerLimit } from './answer-limit';
import type {
  McpCapabilityChangeCallback,
  McpCapabilityChangeEvent,
  McpClientConnection,
  McpClientServiceOptions,
  McpConnectionChangeCallback,
  McpConnectionInfo,
  McpConnectionStatus,
  McpConnectRequest,
  McpHttpTransportOptions,
  McpRemoteAuthConfig,
  McpRemoteAuthContext,
  McpRemoteCapabilities,
  McpStaticCredentials,
  McpUnsubscribeFn,
} from './mcp-client.types';
import { McpStatelessClientAdapter, negotiateRemoteProtocol } from './mcp-stateless-client.adapter';
import { RemoteOAuthTokenSource } from './remote-oauth';
import {
  createRemoteRequestFetch,
  createRemoteRequestScopes,
  withRemoteRequestHeaders,
  type RemoteRequestScopes,
} from './remote-request-headers';
import { finishedResult } from './remote-result';
import {
  CircuitBreakerManager,
  CircuitOpenError,
  HealthCheckManager,
  isConnectionError,
  isRemoteFailure,
  isSessionRefusal,
  isTransientError,
  remoteHttpFailureOf,
  withRetry,
  type CircuitBreaker,
  type CircuitBreakerOptions,
  type HealthChecker,
  type HealthCheckOptions,
  type HealthStatus,
  type RetryOptions,
} from './resilience';

// Default retry options for self-healing
const DEFAULT_RETRY_OPTIONS: RetryOptions = {
  maxAttempts: 3,
  initialDelayMs: 1000,
  maxDelayMs: 10000,
  backoffMultiplier: 2,
  jitterFactor: 0.1,
};

// Default circuit breaker options
const DEFAULT_CIRCUIT_BREAKER_OPTIONS: CircuitBreakerOptions = {
  failureThreshold: 5,
  resetTimeoutMs: 30000,
  successThreshold: 2,
  failureWindowMs: 60000,
};

// Default health check options
const DEFAULT_HEALTH_CHECK_OPTIONS: HealthCheckOptions = {
  intervalMs: 30000,
  timeoutMs: 5000,
  unhealthyThreshold: 3,
  healthyThreshold: 2,
};

// Default service options
const DEFAULT_OPTIONS: Required<McpClientServiceOptions> = {
  capabilityRefreshInterval: 0,
  clientName: 'frontmcp-gateway',
  clientVersion: '1.0.0',
  debug: false,
  // Resilience options
  enableRetry: true,
  retryOptions: DEFAULT_RETRY_OPTIONS,
  enableCircuitBreaker: true,
  circuitBreakerOptions: DEFAULT_CIRCUIT_BREAKER_OPTIONS,
  enableHealthCheck: true,
  healthCheckOptions: DEFAULT_HEALTH_CHECK_OPTIONS,
  enableAutoReconnect: true,
  autoReconnectDelayMs: 5000,
  maxAutoReconnectAttempts: 3,
};

/**
 * Service for managing connections to remote MCP servers.
 *
 * This service handles:
 * - Connection lifecycle (connect, disconnect, reconnect)
 * - Capability discovery (tools, resources, prompts)
 * - Proxy execution (callTool, readResource, getPrompt)
 * - Authentication context forwarding
 * - Event subscriptions for capability and connection changes
 */
export class McpClientService {
  private readonly connections: Map<string, McpClientConnection> = new Map();
  private readonly capabilities: Map<string, McpRemoteCapabilities> = new Map();
  private readonly configs: Map<string, McpConnectRequest> = new Map();
  /** Remote apps already warned that one upstream session carries every caller. */
  private readonly sharedSessionNoted = new Set<string>();
  private readonly oauthSources: Map<string, RemoteOAuthTokenSource> = new Map();
  private readonly options: Required<McpClientServiceOptions>;
  private readonly logger: FrontMcpLogger;

  // Event callbacks
  private readonly capabilityChangeCallbacks: Set<McpCapabilityChangeCallback> = new Set();
  private readonly connectionChangeCallbacks: Set<McpConnectionChangeCallback> = new Set();

  // Refresh timers
  private readonly refreshTimers: Map<string, ReturnType<typeof setInterval>> = new Map();

  // Track refresh-in-progress to prevent overlapping refreshes
  private readonly refreshInProgress: Set<string> = new Set();

  // Resilience components
  private readonly circuitBreakerManager: CircuitBreakerManager;
  private readonly healthCheckManager: HealthCheckManager;
  private readonly reconnectAttempts: Map<string, number> = new Map();
  private readonly reconnectTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();

  constructor(logger: FrontMcpLogger, options: McpClientServiceOptions = {}) {
    this.logger = logger.child('McpClientService');
    this.options = { ...DEFAULT_OPTIONS, ...options };

    // Initialize resilience components
    this.circuitBreakerManager = new CircuitBreakerManager({
      ...this.options.circuitBreakerOptions,
      onStateChange: (state, prev) => {
        this.logger.info(`Circuit breaker state changed: ${prev} -> ${state}`);
      },
    });

    this.healthCheckManager = new HealthCheckManager({
      ...this.options.healthCheckOptions,
      onStatusChange: (appId, status, prev) => {
        this.logger.info(`Health status changed for ${appId}: ${prev} -> ${status}`);
        this.handleHealthStatusChange(appId, status, prev);
      },
    });
  }

  // ═══════════════════════════════════════════════════════════════════
  // CONNECTION MANAGEMENT
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Connect to a remote MCP server. Every caller shares the connection, its refreshes and its health checks, so it is
   * opened outside the request that asks for it.
   */
  connect(request: McpConnectRequest): Promise<McpClientConnection> {
    return startSharedWork(() => this.openConnection(request));
  }

  private async openConnection(request: McpConnectRequest): Promise<McpClientConnection> {
    const { appId, name, url, transportType } = request;

    this.logger.info(`Connecting to remote MCP server: ${appId} at ${shownAddress(url)}`);

    // Check if already connected
    const existing = this.connections.get(appId);
    if (existing && existing.status === 'connected') {
      this.logger.debug(`Already connected to ${appId}`);
      return existing;
    }

    // Store config for reconnection
    this.configs.set(appId, request);
    this.setUpOAuth(request);

    // Update status
    this.updateConnectionStatus(appId, 'connecting');

    const requestScopes = createRemoteRequestScopes();
    try {
      const headers = await this.connectionHeaders(request);
      // Protocol 2026-07-28 remotes are stateless and have no `initialize`, so
      // the upstream SDK client cannot drive them. When selected (or discovered
      // via `auto`), swap in FrontMCP's own client behind an adapter that
      // presents the same surface to everything downstream.
      const connection2026 = await this.tryConnect2026(request, headers, requestScopes);
      if (connection2026) {
        this.storeConnection(appId, connection2026);
        await this.discoverCapabilities(appId);
        this.startCapabilityRefresh(appId, request);
        this.startHealthCheck(appId);
        this.reconnectAttempts.delete(appId);
        this.cancelAutoReconnect(appId);
        this.updateConnectionStatus(appId, 'connected');
        this.logger.info(`Connected to remote MCP server ${appId} using protocol 2026-07-28`);
        return connection2026;
      }

      // Create transport based on type
      const protocolClient = await loadProtocolClient();
      let transport = this.createTransport(protocolClient, request, headers, requestScopes);

      // Create MCP client with configurable name/version
      const client = new protocolClient.Client(
        {
          name: this.options.clientName,
          version: this.options.clientVersion,
        },
        {
          capabilities: {
            // We support receiving notifications
          },
          jsonSchemaValidator: await answerValidator(`The remote app "${appId}"`, this.logger),
        },
      );

      // Connect to server with fallback support for HTTP transport
      try {
        await this.connectWithin(appId, client, transport);
      } catch (connectError) {
        // If Streamable HTTP fails and fallback is enabled, try SSE
        if (this.shouldFallbackToSSE(request)) {
          this.logger.debug(
            `Streamable HTTP connection failed for ${appId}: ${this.failureText(appId, connectError)}. ` +
              `Falling back to SSE transport.`,
          );
          transport = this.createFallbackSSETransport(protocolClient, request, headers, requestScopes);
          await this.connectWithin(appId, client, transport);
        } else {
          throw connectError;
        }
      }

      // Create connection object
      const connection: McpClientConnection = {
        client,
        transport,
        requestScopes,
        status: 'connected',
        connectedAt: new Date(),
        lastHeartbeat: new Date(),
        capabilities: client.getServerCapabilities(),
      };

      // Store connection
      this.storeConnection(appId, connection);
      this.noteSharedUpstreamSession(request);

      // Discover capabilities
      await this.discoverCapabilities(appId);

      // Set up capability refresh if configured
      this.startCapabilityRefresh(appId, request);

      // Start health checking
      this.startHealthCheck(appId);

      // Reset reconnect attempts on successful connection
      this.reconnectAttempts.delete(appId);
      this.cancelAutoReconnect(appId);

      // Notify listeners
      this.updateConnectionStatus(appId, 'connected');

      this.logger.info(`Connected to remote MCP server: ${appId}`);

      return connection;
    } catch (error) {
      requestScopes.unregister();
      this.updateConnectionStatus(appId, 'error', error as Error);
      throw new RemoteConnectionError(appId, url, error as Error);
    }
  }

  /** Keeps `connection` as the remote's own, in place of one that was lost. */
  private storeConnection(appId: string, connection: McpClientConnection): void {
    this.connections.get(appId)?.requestScopes.unregister();
    this.connections.set(appId, connection);
  }

  /**
   * Disconnect from a remote MCP server
   */
  async disconnect(appId: string): Promise<void> {
    this.logger.info(`Disconnecting from remote MCP server: ${appId}`);

    // Stop refresh timer
    this.stopCapabilityRefresh(appId);

    // Stop health check
    this.stopHealthCheck(appId);

    // Cancel any pending auto-reconnect
    this.cancelAutoReconnect(appId);

    // Remove circuit breaker
    this.circuitBreakerManager.removeBreaker(appId);

    const connection = this.connections.get(appId);
    if (!connection) {
      this.logger.debug(`No connection found for ${appId}`);
      return;
    }

    connection.requestScopes.unregister();
    try {
      await connection.client.close();
    } catch (error) {
      this.logger.warn(`Error closing connection to ${appId}: ${this.failureText(appId, error)}`);
    }

    // Clean up
    this.connections.delete(appId);
    this.capabilities.delete(appId);
    this.configs.delete(appId);
    this.oauthSources.delete(appId);

    this.updateConnectionStatus(appId, 'disconnected');

    this.logger.info(`Disconnected from remote MCP server: ${appId}`);
  }

  /**
   * Reconnect to a remote MCP server
   */
  async reconnect(appId: string): Promise<McpClientConnection> {
    this.logger.info(`Reconnecting to remote MCP server: ${appId}`);

    const config = this.configs.get(appId);
    if (!config) {
      throw new RemoteNotConnectedError(appId);
    }

    // Disconnect first
    await this.disconnect(appId);

    // Reconnect
    return this.connect(config);
  }

  /**
   * Get connection status for an app
   */
  getConnectionStatus(appId: string): McpConnectionInfo | undefined {
    const connection = this.connections.get(appId);
    if (!connection) {
      return undefined;
    }

    return {
      appId,
      status: connection.status,
      sessionId: connection.sessionId,
      connectedAt: connection.connectedAt,
      lastHeartbeat: connection.lastHeartbeat,
      capabilities: connection.capabilities,
      error: connection.lastError?.message,
    };
  }

  /**
   * Check if connected to an app
   */
  isConnected(appId: string): boolean {
    const connection = this.connections.get(appId);
    return connection?.status === 'connected';
  }

  // ═══════════════════════════════════════════════════════════════════
  // CAPABILITY DISCOVERY
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Discover capabilities from a remote server
   */
  async discoverCapabilities(appId: string): Promise<McpRemoteCapabilities> {
    this.logger.debug(`Discovering capabilities for ${appId}`);

    const connection = this.getConnection(appId);

    try {
      // Fetch all capabilities in parallel (including resource templates)
      const request = { timeout: this.timeoutOf(appId) };
      const [toolsResult, resourcesResult, resourceTemplatesResult, promptsResult] = await Promise.all([
        this.listToolsInternal(appId, connection, request),
        this.listResourcesInternal(appId, connection, request),
        this.listResourceTemplatesInternal(appId, connection, request),
        this.listPromptsInternal(appId, connection, request),
      ]);

      const capabilities: McpRemoteCapabilities = {
        tools: toolsResult,
        resources: resourcesResult,
        resourceTemplates: resourceTemplatesResult,
        prompts: promptsResult,
        fetchedAt: new Date(),
      };

      // Store capabilities
      const previousCapabilities = this.capabilities.get(appId);
      this.capabilities.set(appId, capabilities);

      // Emit change event if capabilities changed
      if (previousCapabilities) {
        this.emitCapabilityChangeIfNeeded(appId, previousCapabilities, capabilities);
      }

      this.logger.info(
        `Discovered capabilities for ${appId}: ${capabilities.tools.length} tools, ` +
          `${capabilities.resources.length} resources, ${capabilities.prompts.length} prompts`,
      );

      return capabilities;
    } catch (error) {
      throw new RemoteCapabilityDiscoveryError(appId, error as Error);
    }
  }

  /**
   * Get cached capabilities for an app
   */
  getCapabilities(appId: string): McpRemoteCapabilities | undefined {
    return this.capabilities.get(appId);
  }

  /**
   * List tools from a remote server
   */
  async listTools(appId: string): Promise<Tool[]> {
    const cached = this.capabilities.get(appId);
    if (cached) {
      return cached.tools;
    }

    const capabilities = await this.discoverCapabilities(appId);
    return capabilities.tools;
  }

  /**
   * List resources from a remote server
   */
  async listResources(appId: string): Promise<Resource[]> {
    const cached = this.capabilities.get(appId);
    if (cached) {
      return cached.resources;
    }

    const capabilities = await this.discoverCapabilities(appId);
    return capabilities.resources;
  }

  /**
   * List resource templates from a remote server
   */
  async listResourceTemplates(appId: string): Promise<ResourceTemplate[]> {
    const cached = this.capabilities.get(appId);
    if (cached) {
      return cached.resourceTemplates;
    }

    const capabilities = await this.discoverCapabilities(appId);
    return capabilities.resourceTemplates;
  }

  /**
   * List prompts from a remote server
   */
  async listPrompts(appId: string): Promise<Prompt[]> {
    const cached = this.capabilities.get(appId);
    if (cached) {
      return cached.prompts;
    }

    const capabilities = await this.discoverCapabilities(appId);
    return capabilities.prompts;
  }

  // ═══════════════════════════════════════════════════════════════════
  // PROXY EXECUTION
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Call a tool on a remote server with self-healing
   */
  async callTool(
    appId: string,
    toolName: string,
    args: Record<string, unknown>,
    authContext?: McpRemoteAuthContext,
  ): Promise<CallToolResult> {
    this.logger.debug(`Calling tool ${toolName} on ${appId}`);

    // Check circuit breaker
    if (this.options.enableCircuitBreaker) {
      const breaker = this.circuitBreakerManager.getBreaker(appId);
      if (!breaker.canExecute()) {
        const stats = breaker.getStats();
        throw new CircuitOpenError(appId, stats.nextAttemptTime);
      }
    }

    const callerHeaders = await this.callerHeaders(appId, authContext);

    const operation = async (): Promise<CallToolResult> => {
      const connection = this.getConnection(appId);
      const startTime = Date.now();

      try {
        // Verify tool exists
        const capabilities = this.capabilities.get(appId);
        const tool = capabilities?.tools.find((t) => t.name === toolName);
        if (!tool) {
          throw new RemoteToolNotFoundError(appId, toolName);
        }

        const answer = await this.withinTimeout(appId, toolName, () =>
          withRemoteRequestHeaders(connection.requestScopes, callerHeaders, () =>
            connection.client.callTool({ name: toolName, arguments: args }),
          ),
        );
        const result = finishedResult(appId, toolName, answer);

        // Update heartbeat
        connection.lastHeartbeat = new Date();

        const durationMs = Date.now() - startTime;
        this.logger.debug(`Tool ${toolName} on ${appId} completed in ${durationMs}ms`);

        // Record success for circuit breaker and health check
        if (this.options.enableCircuitBreaker) {
          this.circuitBreakerManager.getBreaker(appId).recordSuccess();
        }
        this.healthCheckManager.getChecker(appId)?.markHealthy();

        // The result can be either CallToolResult with content, or a CompatibilityCallToolResult with toolResult
        // We normalize it to CallToolResult format
        return result as unknown as CallToolResult;
      } catch (error) {
        if (isRemoteFailure(error)) void this.countFailure(appId, error as Error, connection);
        // The gateway's own check tells a session the remote ended from a call it refused
        else if (isSessionRefusal(error)) void this.healthCheckManager.getChecker(appId)?.check();

        // Check if this is a connection error that needs auto-reconnect
        if (isConnectionError(error as Error) && this.options.enableAutoReconnect) {
          this.scheduleAutoReconnect(appId);
        }

        if (error instanceof RemoteToolNotFoundError) {
          throw error;
        }
        if (error instanceof RemoteTimeoutError) {
          throw error;
        }
        throw (
          this.authFailureOf(appId, error) ??
          new RemoteToolExecutionError(appId, toolName, error as Error, this.urlOf(appId))
        );
      }
    };

    // Execute with retry if enabled
    if (this.options.enableRetry) {
      return withRetry(operation, {
        ...this.retryOptionsFor(appId),
        isRetryable: (error) => {
          // Don't retry non-transient errors
          if (error instanceof RemoteToolNotFoundError) return false;
          if (error instanceof CircuitOpenError) return false;
          return isTransientError(error);
        },
        onRetry: (attempt, error, delayMs) => {
          this.logger.warn(
            `Retry ${attempt} for tool ${toolName} on ${appId} after ${delayMs}ms: ${this.failureText(appId, error)}`,
          );
        },
      });
    }

    return operation();
  }

  /**
   * Read a resource from a remote server
   */
  async readResource(appId: string, uri: string, authContext?: McpRemoteAuthContext): Promise<ReadResourceResult> {
    this.logger.debug(`Reading resource ${uri} from ${appId}`);

    const connection = this.getConnection(appId);
    const startTime = Date.now();

    try {
      const callerHeaders = await this.callerHeaders(appId, authContext);
      const answer = await this.withinTimeout(appId, uri, () =>
        withRemoteRequestHeaders(connection.requestScopes, callerHeaders, () =>
          connection.client.readResource({ uri }),
        ),
      );
      const result = finishedResult(appId, uri, answer);

      // Update heartbeat
      connection.lastHeartbeat = new Date();

      const durationMs = Date.now() - startTime;
      this.logger.debug(`Resource ${uri} from ${appId} read in ${durationMs}ms`);

      return result;
    } catch (error) {
      if (error instanceof RemoteTimeoutError) throw error;
      // Check if it's a not found error
      const errorMessage = (error as Error).message?.toLowerCase() || '';
      if (errorMessage.includes('not found') || errorMessage.includes('404')) {
        throw new RemoteResourceNotFoundError(appId, uri);
      }
      throw (
        this.authFailureOf(appId, error) ?? new RemoteResourceReadError(appId, uri, error as Error, this.urlOf(appId))
      );
    }
  }

  /**
   * Get a prompt from a remote server
   */
  async getPrompt(
    appId: string,
    promptName: string,
    args: Record<string, string>,
    authContext?: McpRemoteAuthContext,
  ): Promise<GetPromptResult> {
    this.logger.debug(`Getting prompt ${promptName} from ${appId}`);

    const connection = this.getConnection(appId);
    const startTime = Date.now();

    try {
      // Verify prompt exists
      const capabilities = this.capabilities.get(appId);
      const prompt = capabilities?.prompts.find((p) => p.name === promptName);
      if (!prompt) {
        throw new RemotePromptNotFoundError(appId, promptName);
      }

      const callerHeaders = await this.callerHeaders(appId, authContext);
      const answer = await this.withinTimeout(appId, promptName, () =>
        withRemoteRequestHeaders(connection.requestScopes, callerHeaders, () =>
          connection.client.getPrompt({ name: promptName, arguments: args }),
        ),
      );
      const result = finishedResult(appId, promptName, answer);

      // Update heartbeat
      connection.lastHeartbeat = new Date();

      const durationMs = Date.now() - startTime;
      this.logger.debug(`Prompt ${promptName} from ${appId} retrieved in ${durationMs}ms`);

      return result;
    } catch (error) {
      if (error instanceof RemotePromptNotFoundError || error instanceof RemoteTimeoutError) {
        throw error;
      }
      throw (
        this.authFailureOf(appId, error) ??
        new RemotePromptGetError(appId, promptName, error as Error, this.urlOf(appId))
      );
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  // EVENT SUBSCRIPTIONS
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Subscribe to capability change events
   */
  onCapabilityChange(callback: McpCapabilityChangeCallback): McpUnsubscribeFn {
    this.capabilityChangeCallbacks.add(callback);
    return () => {
      this.capabilityChangeCallbacks.delete(callback);
    };
  }

  /**
   * Subscribe to connection status change events
   */
  onConnectionChange(callback: McpConnectionChangeCallback): McpUnsubscribeFn {
    this.connectionChangeCallbacks.add(callback);
    return () => {
      this.connectionChangeCallbacks.delete(callback);
    };
  }

  // ═══════════════════════════════════════════════════════════════════
  // AUTH RESOLUTION
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Resolve authentication headers for a remote request. With `requireCredentials`, a `forward` or `mapped` call that has
   * no credentials to send fails with `RemoteAuthError`.
   */
  async resolveAuthHeaders(
    appId: string,
    authConfig: McpRemoteAuthConfig | undefined,
    gatewayAuthInfo?: AuthInfo,
    requireCredentials = false,
  ): Promise<Record<string, string>> {
    if (!authConfig) {
      return {};
    }

    switch (authConfig.mode) {
      case 'static':
        return this.buildAuthHeaders(authConfig.credentials);

      case 'forward': {
        const token = authConfig.tokenClaim
          ? decodeJwtPayloadSafe(gatewayAuthInfo?.token)?.[authConfig.tokenClaim]
          : gatewayAuthInfo?.token;
        if (typeof token !== 'string' || token.length === 0) {
          if (requireCredentials) {
            throw new RemoteAuthError(appId, 'the caller has no token to forward (remoteAuth mode "forward")');
          }
          this.logger.warn(`No gateway auth token to forward for ${appId}`);
          return {};
        }
        const headerName = authConfig.headerName || 'Authorization';
        return { [headerName]: `Bearer ${token}` };
      }

      case 'mapped': {
        let credentials: McpStaticCredentials;
        let headers: Record<string, string>;
        try {
          credentials = await authConfig.mapper(gatewayAuthInfo);
          headers = this.buildAuthHeaders(credentials);
        } catch (error) {
          throw new RemoteAuthError(appId, `Auth mapping failed: ${(error as Error).message}`);
        }
        if (requireCredentials && !credentials.value) {
          throw new RemoteAuthError(appId, 'the remoteAuth mapper gave no credentials for the caller');
        }
        return headers;
      }

      case 'oauth': {
        const oauth = this.oauthSources.get(appId);
        return oauth ? { Authorization: await oauth.authorization() } : {};
      }

      default:
        return {};
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  // CLEANUP
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Disconnect from all remote servers and clean up
   */
  async dispose(): Promise<void> {
    this.logger.info('Disposing McpClientService');

    // Stop all refresh timers
    for (const appId of this.refreshTimers.keys()) {
      this.stopCapabilityRefresh(appId);
    }

    // Cancel all auto-reconnect timers
    for (const appId of this.reconnectTimers.keys()) {
      this.cancelAutoReconnect(appId);
    }

    // Dispose health check manager
    this.healthCheckManager.dispose();

    // Reset all circuit breakers
    this.circuitBreakerManager.resetAll();

    // Disconnect from all servers
    const disconnectPromises: Promise<void>[] = [];
    for (const appId of this.connections.keys()) {
      disconnectPromises.push(this.disconnect(appId));
    }
    await Promise.all(disconnectPromises);

    // Clear all callbacks
    this.capabilityChangeCallbacks.clear();
    this.connectionChangeCallbacks.clear();

    this.logger.info('McpClientService disposed');
  }

  // ═══════════════════════════════════════════════════════════════════
  // PRIVATE HELPERS
  // ═══════════════════════════════════════════════════════════════════

  /** A call whose `remoteAuth` mapper failed, or whose credentials the remote refused (HTTP 401), fails with `RemoteAuthError`. */
  private authFailureOf(appId: string, error: unknown): RemoteAuthError | undefined {
    if (error instanceof RemoteAuthError) return error;
    return remoteHttpFailureOf(error)?.status === 401
      ? new RemoteAuthError(appId, 'the remote server refused the credentials (HTTP 401)')
      : undefined;
  }

  /** `forward`/`mapped` over a stateful remote: one upstream session carries every caller, so say so once per app. */
  private noteSharedUpstreamSession(request: McpConnectRequest): void {
    const mode = request.auth?.mode;
    if ((mode !== 'forward' && mode !== 'mapped') || this.sharedSessionNoted.has(request.appId)) return;
    this.sharedSessionNoted.add(request.appId);
    this.logger.warn(
      `Remote app ${request.appId} uses remoteAuth '${mode}' over the stateful MCP protocol: one upstream session ` +
        '(one Mcp-Session-Id) carries the calls of every caller, each with its own credentials, so whatever the remote ' +
        'keeps per session (session memory, subscriptions, log level, pending requests) is shared by all of them. ' +
        "Use it only with a remote that keeps no caller state per session, or one that serves protocol '2026-07-28', " +
        'which has no sessions.',
    );
  }

  /** The headers every request to the remote carries: `transportOptions.headers` and static `remoteAuth` credentials. */
  private async connectionHeaders(request: McpConnectRequest): Promise<Record<string, string> | undefined> {
    const configured = (request.transportOptions as McpHttpTransportOptions | undefined)?.headers;
    const credentials =
      request.auth?.mode === 'static' ? await this.resolveAuthHeaders(request.appId, request.auth) : {};
    const headers = { ...configured, ...credentials };
    return Object.keys(headers).length > 0 ? headers : undefined;
  }

  /** The headers one call adds for its caller: the ones it names, and a forwarded token or mapped credentials. */
  private async callerHeaders(appId: string, authContext?: McpRemoteAuthContext): Promise<Record<string, string>> {
    const auth = this.configs.get(appId)?.auth;
    const fromCaller =
      auth?.mode === 'forward' || auth?.mode === 'mapped'
        ? await this.resolveAuthHeaders(
            appId,
            auth,
            authContext?.authInfo as AuthInfo | undefined,
            authContext?.withoutCredentials,
          )
        : {};
    return { ...authContext?.headers, ...fromCaller };
  }

  /** The retry policy for calls to `appId`: its `retryAttempts` and `retryDelayMs`, else the service's. */
  private retryOptionsFor(appId: string): RetryOptions {
    const transportOptions = this.configs.get(appId)?.transportOptions as McpHttpTransportOptions | undefined;
    return {
      ...this.options.retryOptions,
      ...(transportOptions?.retryAttempts !== undefined && { maxAttempts: transportOptions.retryAttempts + 1 }),
      ...(transportOptions?.retryDelayMs !== undefined && { initialDelayMs: transportOptions.retryDelayMs }),
    };
  }

  /** Client credentials for a remote with `remoteAuth: { mode: 'oauth', clientId, clientSecret }`. */
  private setUpOAuth(request: McpConnectRequest): void {
    const { appId, auth } = request;
    if (auth?.mode !== 'oauth') return;
    if (auth.clientId === undefined || auth.clientSecret === undefined) {
      this.logger.warn(`remoteAuth oauth for ${appId} has no clientId and clientSecret, so no credentials are sent`);
      return;
    }
    if (this.oauthSources.has(appId)) return;
    const { clientId, clientSecret, scope, tokenUrl, issuer } = auth;
    this.oauthSources.set(
      appId,
      new RemoteOAuthTokenSource(appId, request.url, { clientId, clientSecret, scope, tokenUrl, issuer }),
    );
  }

  /** The `fetch` a transport to the remote sends through, with the connection's OAuth token when it has one. */
  private remoteFetchOf(
    request: McpConnectRequest,
    headers: Record<string, string> | undefined,
    requestScopes: RemoteRequestScopes,
  ): typeof fetch {
    return createRemoteRequestFetch(requestScopes, headers !== undefined, this.oauthSources.get(request.appId));
  }

  /** Milliseconds one request to `appId` may take: its `transportOptions.timeout`, else 30 seconds. */
  private timeoutOf(appId: string): number {
    return (this.configs.get(appId)?.transportOptions as McpHttpTransportOptions | undefined)?.timeout ?? 30000;
  }

  /** `run`, failing with `RemoteTimeoutError` naming `operation` once it takes longer than the app's timeout. */
  private async withinTimeout<T>(appId: string, operation: string, run: () => Promise<T>): Promise<T> {
    const timeout = this.timeoutOf(appId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new RemoteTimeoutError(appId, operation, timeout)), timeout);
    });
    return Promise.race([run(), timedOut]).finally(() => clearTimeout(timer));
  }

  /** Connects `client` over `transport` within the app's timeout; a connection that times out is closed. */
  private async connectWithin(
    appId: string,
    client: McpClientConnection['client'],
    transport: Transport,
  ): Promise<void> {
    try {
      await this.withinTimeout(appId, 'connect', () => client.connect(transport));
    } catch (error) {
      if (error instanceof RemoteTimeoutError) await transport.close().catch(() => undefined);
      throw error;
    }
  }

  private getConnection(appId: string): McpClientConnection {
    const connection = this.connections.get(appId);
    if (!connection || connection.status !== 'connected') {
      throw new RemoteNotConnectedError(appId);
    }
    return connection;
  }

  /**
   * Create transport for a remote connection.
   *
   * Note: For HTTP transport with fallback, the initial transport is Streamable HTTP.
   * If connection fails with Streamable HTTP, use createFallbackTransport() to get SSE.
   */
  /**
   * Build a 2026-07-28 connection when the remote is on that revision.
   *
   * Returns `undefined` for every other case so the legacy path below runs
   * completely untouched — the default for an unconfigured remote.
   */
  private async tryConnect2026(
    request: McpConnectRequest,
    headers: Record<string, string> | undefined,
    requestScopes: RemoteRequestScopes,
  ): Promise<McpClientConnection | undefined> {
    const httpOptions = request.transportOptions as McpHttpTransportOptions | undefined;

    if (request.transportType !== 'http') {
      // 2026-07-28 is defined only over Streamable HTTP. Silently falling back
      // to the legacy client would leave the caller believing it negotiated a
      // revision it never got, so an explicit request is refused.
      if (httpOptions?.protocolVersion === '2026-07-28') {
        throw new InternalMcpError(
          `protocolVersion "2026-07-28" requires transportType "http", got "${request.transportType}"`,
          'UNSUPPORTED_TRANSPORT_TYPE',
        );
      }
      return undefined;
    }
    const remoteFetch = this.remoteFetchOf(request, headers, requestScopes);
    const requestTimeoutMs = this.timeoutOf(request.appId);
    const negotiated = await negotiateRemoteProtocol(request.url, httpOptions?.protocolVersion, headers, remoteFetch, {
      requestTimeoutMs,
    });
    if (negotiated !== '2026-07-28') return undefined;

    const adapter = new McpStatelessClientAdapter({
      url: request.url,
      clientInfo: { name: this.options.clientName, version: this.options.clientVersion },
      headers,
      fetchImpl: remoteFetch,
      requestTimeoutMs,
      maxTaskWaitMs: requestTimeoutMs,
    });
    await adapter.connect();

    return {
      // The adapter implements the subset of `Client` this service uses; the
      // cast keeps `McpClientConnection` from having to become a union type
      // that every consumer would then have to narrow.
      client: adapter as unknown as McpClientConnection['client'],
      // No `transport`: this revision is stateless, so there is nothing to keep.
      requestScopes,
      status: 'connected',
      connectedAt: new Date(),
      lastHeartbeat: new Date(),
      capabilities: adapter.getServerCapabilities(),
    };
  }

  private createTransport(
    protocolClient: ProtocolClientModule,
    request: McpConnectRequest,
    headers: Record<string, string> | undefined,
    requestScopes: RemoteRequestScopes,
  ): Transport {
    const { transportType, url } = request;
    const options = {
      requestInit: headers ? { headers } : undefined,
      fetch: withAnswerLimit(this.remoteFetchOf(request, headers, requestScopes)),
    };

    switch (transportType) {
      case 'http':
        // Start with Streamable HTTP - fallback to SSE happens during connect() if needed
        return new protocolClient.StreamableHTTPClientTransport(new URL(url), options);

      case 'sse':
        return new protocolClient.SSEClientTransport(new URL(url), options);

      case 'worker':
      case 'npm':
      case 'esm':
        // TODO: Implement these transports
        throw new MethodNotImplementedError('McpClientService', `createTransport[${transportType}]`);

      default:
        throw new UnsupportedTransportTypeError(transportType);
    }
  }

  /**
   * Create fallback SSE transport when Streamable HTTP fails
   */
  private createFallbackSSETransport(
    { SSEClientTransport }: ProtocolClientModule,
    request: McpConnectRequest,
    headers: Record<string, string> | undefined,
    requestScopes: RemoteRequestScopes,
  ): Transport {
    return new SSEClientTransport(new URL(request.url), {
      requestInit: headers ? { headers } : undefined,
      fetch: withAnswerLimit(this.remoteFetchOf(request, headers, requestScopes)),
    });
  }

  /**
   * Check if fallback to SSE is enabled for a request
   */
  private shouldFallbackToSSE(request: McpConnectRequest): boolean {
    if (request.transportType !== 'http') return false;
    const httpOptions = request.transportOptions as McpHttpTransportOptions | undefined;
    return httpOptions?.fallbackToSSE ?? true;
  }

  // Each list follows `nextCursor` to the end: a FrontMCP remote pages its lists
  // (40 per page by default), and proxying only the first page silently dropped
  // everything after it.
  private async listToolsInternal(
    appId: string,
    connection: McpClientConnection,
    request: { timeout: number },
  ): Promise<Tool[]> {
    try {
      return await listAllPages('tools/list', async (cursor) => {
        const result = await connection.client.listTools(cursor ? { cursor } : undefined, request);
        return { items: result.tools, nextCursor: result.nextCursor };
      });
    } catch (error) {
      this.logger.warn(`Failed to list tools: ${this.failureText(appId, error)}`);
      return [];
    }
  }

  private async listResourcesInternal(
    appId: string,
    connection: McpClientConnection,
    request: { timeout: number },
  ): Promise<Resource[]> {
    try {
      return await listAllPages('resources/list', async (cursor) => {
        const result = await connection.client.listResources(cursor ? { cursor } : undefined, request);
        return { items: result.resources, nextCursor: result.nextCursor };
      });
    } catch (error) {
      this.logger.warn(`Failed to list resources: ${this.failureText(appId, error)}`);
      return [];
    }
  }

  private async listResourceTemplatesInternal(
    appId: string,
    connection: McpClientConnection,
    request: { timeout: number },
  ): Promise<ResourceTemplate[]> {
    try {
      return await listAllPages('resources/templates/list', async (cursor) => {
        const result = await connection.client.listResourceTemplates(cursor ? { cursor } : undefined, request);
        return { items: result.resourceTemplates, nextCursor: result.nextCursor };
      });
    } catch (error) {
      this.logger.warn(`Failed to list resource templates: ${this.failureText(appId, error)}`);
      return [];
    }
  }

  private async listPromptsInternal(
    appId: string,
    connection: McpClientConnection,
    request: { timeout: number },
  ): Promise<Prompt[]> {
    try {
      return await listAllPages('prompts/list', async (cursor) => {
        const result = await connection.client.listPrompts(cursor ? { cursor } : undefined, request);
        return { items: result.prompts, nextCursor: result.nextCursor };
      });
    } catch (error) {
      this.logger.warn(`Failed to list prompts: ${this.failureText(appId, error)}`);
      return [];
    }
  }

  private failureText(appId: string, error: unknown): string {
    return remoteFailureText(error as Error, this.urlOf(appId));
  }

  /** The address of a remote app, or an empty text when it has none. */
  urlOf(appId: string): string {
    return this.configs.get(appId)?.url ?? '';
  }

  private updateConnectionStatus(appId: string, status: McpConnectionStatus, error?: Error): void {
    const connection = this.connections.get(appId);
    if (connection) {
      connection.status = status;
      connection.lastError = error;
    }

    // Notify listeners
    for (const callback of this.connectionChangeCallbacks) {
      try {
        callback(appId, status, error);
      } catch (e) {
        this.logger.error(`Connection change callback error: ${(e as Error).message}`);
      }
    }
  }

  private emitCapabilityChangeIfNeeded(
    appId: string,
    previous: McpRemoteCapabilities,
    current: McpRemoteCapabilities,
  ): void {
    const changes: McpCapabilityChangeEvent[] = [];
    const changed = (before: readonly unknown[], after: readonly unknown[]) =>
      JSON.stringify(before) !== JSON.stringify(after);
    const kinds = [
      { kind: 'tools', before: previous.tools, after: current.tools },
      {
        kind: 'resources',
        before: [...previous.resources, ...previous.resourceTemplates],
        after: [...current.resources, ...current.resourceTemplates],
      },
      { kind: 'prompts', before: previous.prompts, after: current.prompts },
    ] as const;

    for (const { kind, before, after } of kinds) {
      if (changed(before, after)) {
        changes.push({ appId, kind, previousCount: before.length, newCount: after.length, timestamp: new Date() });
      }
    }

    // Emit events
    for (const event of changes) {
      for (const callback of this.capabilityChangeCallbacks) {
        try {
          callback(event);
        } catch (e) {
          this.logger.error(`Capability change callback error: ${(e as Error).message}`);
        }
      }
    }
  }

  private startCapabilityRefresh(appId: string, request: McpConnectRequest): void {
    const interval = request.refreshInterval ?? this.options.capabilityRefreshInterval;
    if (interval <= 0) {
      return;
    }

    const timer = setInterval(async () => {
      // Prevent overlapping refreshes
      if (this.refreshInProgress.has(appId)) {
        this.logger.debug(`Skipping capability refresh for ${appId} - already in progress`);
        return;
      }

      this.refreshInProgress.add(appId);
      try {
        await this.discoverCapabilities(appId);
      } catch (error) {
        this.logger.warn(`Capability refresh failed for ${appId}: ${(error as Error).message}`);
      } finally {
        this.refreshInProgress.delete(appId);
      }
    }, interval);

    this.refreshTimers.set(appId, timer);
  }

  private stopCapabilityRefresh(appId: string): void {
    const timer = this.refreshTimers.get(appId);
    if (timer) {
      clearInterval(timer);
      this.refreshTimers.delete(appId);
    }
  }

  private buildAuthHeaders(credentials: McpStaticCredentials): Record<string, string> {
    switch (credentials.type) {
      case 'bearer':
        return { Authorization: `Bearer ${credentials.value}` };
      case 'basic':
        return { Authorization: `Basic ${credentials.value}` };
      case 'apiKey':
        return { [credentials.headerName || 'X-API-Key']: credentials.value };
      default:
        return {};
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  // SELF-HEALING HELPERS
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Schedule an auto-reconnect attempt for an app
   */
  private scheduleAutoReconnect(appId: string): void {
    // Don't schedule if already scheduled
    if (this.reconnectTimers.has(appId)) {
      return;
    }

    const { autoReconnectDelayMs, maxAutoReconnectAttempts } = this.options;
    if (maxAutoReconnectAttempts <= 0) return;

    const attempts = this.reconnectAttempts.get(appId) ?? 0;
    if (attempts === maxAutoReconnectAttempts) {
      this.logger.warn(
        `${appId} is still away after ${attempts} auto-reconnect attempts: it is tried again at the longest pause`,
      );
    }

    const delay = autoReconnectDelayMs * Math.pow(2, Math.min(attempts, maxAutoReconnectAttempts - 1));
    this.logger.info(`Scheduling auto-reconnect for ${appId} in ${delay}ms (attempt ${attempts + 1})`);

    const reconnect = async () => {
      this.reconnectTimers.delete(appId);

      try {
        await this.reconnect(appId);
        this.logger.info(`Auto-reconnect successful for ${appId}`);
        this.reconnectAttempts.delete(appId);

        // Reset circuit breaker on successful reconnect
        if (this.options.enableCircuitBreaker) {
          this.circuitBreakerManager.getBreaker(appId).reset();
        }
      } catch (error) {
        this.logger.error(`Auto-reconnect failed for ${appId}: ${(error as Error).message}`);
        // Kept here, as each reconnect disconnects first, which forgets the attempts
        this.reconnectAttempts.set(appId, attempts + 1);
        this.scheduleAutoReconnect(appId);
      }
    };
    // Set by the call that found the connection broken, for everybody
    const timer = setTimeout(() => startSharedWork(reconnect), delay);

    this.reconnectTimers.set(appId, timer);
  }

  /**
   * Cancel scheduled auto-reconnect for an app
   */
  private cancelAutoReconnect(appId: string): void {
    const timer = this.reconnectTimers.get(appId);
    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(appId);
    }
    this.reconnectAttempts.delete(appId);
  }

  /**
   * Handle health status changes for proactive healing
   */
  private handleHealthStatusChange(appId: string, status: HealthStatus, previousStatus: HealthStatus): void {
    if (status === 'unhealthy' && previousStatus !== 'unhealthy') {
      // Connection became unhealthy - try to reconnect
      this.logger.warn(`Connection to ${appId} became unhealthy, attempting recovery`);

      if (this.options.enableAutoReconnect) {
        this.scheduleAutoReconnect(appId);
      }
    } else if (status === 'healthy' && previousStatus === 'unhealthy') {
      // Connection recovered
      this.logger.info(`Connection to ${appId} recovered`);
      this.cancelAutoReconnect(appId);

      // Reset circuit breaker
      if (this.options.enableCircuitBreaker) {
        this.circuitBreakerManager.getBreaker(appId).reset();
      }
    }
  }

  /**
   * Counts a failed call for the circuit breaker and the health of its remote. A call without an answer counts only while
   * the gateway's own check fails too: one long call is no failure of the remote.
   */
  private async countFailure(appId: string, error: Error, connection: McpClientConnection): Promise<void> {
    const checker = this.healthCheckManager.getChecker(appId);
    if (remoteHttpFailureOf(error)) checker?.markUnhealthy(error);
    else if (checker && (await checker.check()).consecutiveFailures === 0) return;
    if (this.options.enableCircuitBreaker && this.connections.get(appId) === connection) {
      this.circuitBreakerManager.getBreaker(appId).recordFailure(error);
    }
  }

  /**
   * Start health checking for an app
   */
  private startHealthCheck(appId: string): void {
    if (!this.options.enableHealthCheck) return;

    // Create a health check function that pings the server
    const checkFn = async () => {
      const connection = this.connections.get(appId);
      if (!connection || connection.status !== 'connected') {
        throw new TransportNotConnectedError();
      }
      // Simple ping - list tools as a health check
      await connection.client.listTools().catch((error: unknown) => {
        throw new Error(callFailureText(error as Error, this.urlOf(appId)), { cause: error });
      });
    };

    this.healthCheckManager.addChecker(appId, checkFn, this.options.healthCheckOptions);
  }

  /**
   * Stop health checking for an app
   */
  private stopHealthCheck(appId: string): void {
    this.healthCheckManager.removeChecker(appId);
  }

  // ═══════════════════════════════════════════════════════════════════
  // RESILIENCE STATUS
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Get circuit breaker status for an app
   */
  getCircuitBreakerStatus(appId: string): ReturnType<CircuitBreaker['getStats']> | undefined {
    if (!this.options.enableCircuitBreaker) return undefined;
    return this.circuitBreakerManager.getBreaker(appId).getStats();
  }

  /**
   * Get health check status for an app
   */
  getHealthStatus(appId: string): ReturnType<HealthChecker['getLastResult']> | undefined {
    return this.healthCheckManager.getChecker(appId)?.getLastResult();
  }

  /**
   * Manually reset circuit breaker for an app
   */
  resetCircuitBreaker(appId: string): void {
    if (this.options.enableCircuitBreaker) {
      this.circuitBreakerManager.getBreaker(appId).reset();
    }
  }

  /**
   * Force a health check for an app
   */
  async forceHealthCheck(appId: string): Promise<void> {
    const checker = this.healthCheckManager.getChecker(appId);
    if (checker) {
      await checker.check();
    }
  }
}
