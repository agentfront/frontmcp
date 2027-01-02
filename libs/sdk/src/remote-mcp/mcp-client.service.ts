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
import { sha256Hex, SharedRun, shownAddress, startSharedWork } from '@frontmcp/utils';

import { loadProtocolClient, type ProtocolClientModule } from '#protocol-client';

import { DEFAULT_REMOTE_MAX_WAIT_MS, type FrontMcpLogger } from '../common';
import type { RemoteEnterpriseAuthConfig } from '../common/metadata/app.metadata';
import {
  DEFAULT_LIST_LIMITS,
  listAllPages,
  MAX_LIST_PAGES,
  type ListLimits,
} from '../common/utils/list-all-pages.utils';
import { questionSubjectOf } from '../elicitation/questions/question-subject';
import { InternalMcpError, ListTooLongError, PublicMcpError } from '../errors/mcp.error';
import {
  callFailureText,
  connectionFailureText,
  RemoteAuthError,
  RemoteCapabilityDiscoveryError,
  RemoteConnectionError,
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
import { answerValidatorOf } from '../schema/answer-validator';
import { isCredentialName } from '../scope/flows/request-log.redaction';
import { runAfter } from '../utils/timer.utils';
import { withAnswerLimit } from './answer-limit';
import { remoteClientCapabilities } from './client-capabilities';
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
  McpRemoteCallOptions,
  McpRemoteCapabilities,
  McpStaticCredentials,
  McpUnsubscribeFn,
} from './mcp-client.types';
import { McpStatelessClientAdapter, negotiateRemoteProtocol } from './mcp-stateless-client.adapter';
import { limitLists } from './paged-lists';
import { RemoteEnterpriseTokenSource } from './remote-enterprise';
import { RemoteOAuthTokenSource } from './remote-oauth';
import {
  createRemoteRequestFetch,
  createRemoteRequestScopes,
  withRemoteAnswer,
  withRemoteRequestHeaders,
  type RemoteRequestScopes,
  type RemoteTokenSource,
} from './remote-request-headers';
import { RemoteWagTokenSource } from './remote-wag';
import {
  CircuitBreakerManager,
  CircuitOpenError,
  HealthCheckManager,
  isConnectionError,
  isRemoteFailure,
  isTransientError,
  remoteHttpFailureOf,
  surelyDidNotRun,
  withRetry,
  type CircuitBreaker,
  type CircuitBreakerOptions,
  type HealthChecker,
  type HealthCheckOptions,
  type HealthStatus,
  type RetryOptions,
} from './resilience';
import { signInExtensionsOf } from './sign-in-extensions';
import { signedInPersonOf, type SignedInPerson } from './signed-in-person';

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

/** A remote's token source, and the URL and `remoteAuth` it sends credentials for. */
interface RemoteTokenSourceEntry {
  source: RemoteTokenSource;
  url: string;
  auth: McpConnectRequest['auth'];
}

/** The upstream sessions a forward, mapped or enterprise remote keeps open, one per caller, unless `remoteAuth.maxSessions` says. */
const DEFAULT_CALLER_SESSIONS = 100;
/** The longest a caller session's end request may hold a close, before the client closes anyway. */
const CALLER_SESSION_END_MAX_MS = 5_000;

/** What the client tells a remote it can do: the sign-in extensions its `remoteAuth` uses, and nothing else. */
function clientCapabilitiesFor(auth: McpRemoteAuthConfig | undefined): {
  extensions?: Record<string, Record<string, never>>;
} {
  const ids = signInExtensionsOf(auth);
  return ids.length > 0 ? { extensions: Object.fromEntries(ids.map((id) => [id, {}])) } : {};
}

/** What the client tells a remote it can do: what `client` turns on, and the sign-in extensions. */
function allCapabilitiesFor(
  { auth, client }: McpConnectRequest,
  protocol: '2026-07-28' | 'session',
): ReturnType<typeof remoteClientCapabilities> {
  const own = remoteClientCapabilities(client, protocol);
  const extensions = { ...own.extensions, ...clientCapabilitiesFor(auth).extensions };
  return Object.keys(extensions).length > 0 ? { ...own, extensions } : own;
}

/** Whether the remote says, in the list its caller sees, that a second run of its tool does no harm. */
function mayRunTwice(listed: McpRemoteCapabilities | undefined, toolName: string): boolean {
  const annotations = listed?.tools.find(({ name }) => name === toolName)?.annotations;
  return annotations?.readOnlyHint === true || annotations?.idempotentHint === true;
}

/** Whether `error` is an answer remotes give to a session they no longer have: HTTP 404, and 400 of many. */
function isSessionRefusal(error: unknown): boolean {
  const status = remoteHttpFailureOf(error)?.status;
  return status === 404 || status === 400;
}

/** One caller's upstream session at a remote, and the credentials it was opened with. */
interface CallerSession {
  connection: Promise<McpClientConnection>;
  headers: Record<string, string>;
  /** Operations running on the session: a busy session is never evicted. */
  inFlight: number;
  /** Out of use after a lost connection: it closes when its last operation ends. */
  retired?: boolean;
  /** Whose session it is, on a remote with `remoteAuth: { mode: 'enterprise' }`. */
  person?: SignedInPerson;
  /** The client session that used it last. */
  clientSessionId?: string;
  /** What the remote lists for that person. */
  capabilities?: McpRemoteCapabilities;
  discovery?: SharedRun<McpRemoteCapabilities>;
}

/** A caller's connection, held until `release` so its session is not evicted mid-operation. */
interface CallerConnectionLease {
  connection: McpClientConnection;
  session?: CallerSession;
  release: () => void;
}

/** What one list of a remote may hold. */
function listLimitsOf(request: McpConnectRequest | undefined): ListLimits {
  const options = request?.transportOptions as McpHttpTransportOptions | undefined;
  return {
    maxEntries: options?.maxListEntries ?? DEFAULT_LIST_LIMITS.maxEntries,
    maxBytes: options?.maxListBytes ?? DEFAULT_LIST_LIMITS.maxBytes,
  };
}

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
  private readonly warnedOfOptions = new Set<string>();
  /** Each remote's token source, with the URL and `remoteAuth` it was made for. */
  private readonly tokenSources: Map<string, RemoteTokenSourceEntry> = new Map();
  /** The token source of each remote that people sign in at as themselves (`remoteAuth: { mode: 'enterprise' }`). */
  private readonly enterpriseSources: Map<string, RemoteEnterpriseTokenSource> = new Map();
  /** The upstream sessions by caller of each forward, mapped or enterprise remote, the least recently used first. */
  private readonly callerSessions: Map<string, Map<string, CallerSession>> = new Map();
  /** Remotes that disconnect: they admit no new caller session. */
  private readonly closingCallerSessions = new Set<string>();
  /** Closes of caller sessions already out of a remote's map, which `disconnect` awaits. */
  private readonly pendingCallerCloses: Map<string, Set<Promise<void>>> = new Map();
  /** Sessions out of use with operations still running, which `disconnect` also closes. */
  private readonly retiredCallerSessions: Map<string, Set<CallerSession>> = new Map();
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
    const { appId, url } = request;

    this.logger.info(`Connecting to remote MCP server: ${appId} at ${shownAddress(url)}`);

    // Check if already connected
    const existing = this.connections.get(appId);
    if (existing && existing.status === 'connected') {
      this.logger.debug(`Already connected to ${appId}`);
      return existing;
    }

    // Store config for reconnection
    this.configs.set(appId, request);
    if (request.auth?.mode === 'enterprise') return this.admitPeople(request, request.auth);
    this.setUpTokenSource(request);

    // Update status
    this.updateConnectionStatus(appId, 'connecting');

    const requestScopes = createRemoteRequestScopes();
    try {
      const headers = await this.connectionHeaders(request);
      this.requireStatelessForCallerIdentity(request);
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

      const { client, transport } = await this.openSessionClient(request, headers, requestScopes);
      this.warnOfUnusedOptions(request);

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

  /** Says once per app which of its `client` options a session has no use for. */
  private warnOfUnusedOptions({ appId, client = {} }: McpConnectRequest): void {
    const unused = (['input', 'tasks', 'maxWaitMs'] as const).filter((option) => client[option] !== undefined);
    if (unused.length === 0 || this.warnedOfOptions.has(appId)) return;
    this.warnedOfOptions.add(appId);
    this.logger.warn(
      `The remote app "${appId}" is called over a session, where ${unused.map((option) => `client.${option}`).join(' and ')} ` +
        "has no effect. It needs a remote on protocol 2026-07-28 (transportOptions.protocolVersion '2026-07-28' or 'auto').",
    );
  }

  /** Readies a remote people sign in at as themselves: it has no connection of its own, and each person's opens later. */
  private admitPeople(request: McpConnectRequest, auth: RemoteEnterpriseAuthConfig): McpClientConnection {
    const { appId, url, signInProofs } = request;
    const source = new RemoteEnterpriseTokenSource(appId, url, auth, { logger: this.logger, signInProofs });
    this.enterpriseSources.set(appId, source);
    const connection: McpClientConnection = {
      client: { close: async () => undefined } as McpClientConnection['client'],
      requestScopes: createRemoteRequestScopes(),
      status: 'connected',
      connectedAt: new Date(),
    };
    this.storeConnection(appId, connection);
    this.capabilities.set(appId, {
      tools: [],
      resources: [],
      resourceTemplates: [],
      prompts: [],
      fetchedAt: new Date(),
    });
    this.updateConnectionStatus(appId, 'connected');
    return connection;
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

    this.closingCallerSessions.add(appId);
    try {
      await this.closeCallerSessions(appId);
      await this.closeSharedConnection(appId);
    } finally {
      this.closingCallerSessions.delete(appId);
    }
  }

  /** Closes the remote's own connection and forgets the remote. */
  private async closeSharedConnection(appId: string): Promise<void> {
    this.enterpriseSources.get(appId)?.clear();
    this.enterpriseSources.delete(appId);
    const connection = this.connections.get(appId);
    if (!connection) {
      this.configs.delete(appId);
      this.tokenSources.delete(appId);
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
    this.tokenSources.delete(appId);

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
    const known = this.capabilities.get(appId);
    // Nobody is there without a person: their lists come from `capabilitiesFor`
    if (known && this.enterpriseSources.has(appId)) return known;

    try {
      const capabilities = await this.listEverything(appId, connection, known);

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

  /** Everything the remote lists on `connection`, asked in parallel. A list too long to keep stays as `earlier` has it. */
  private async listEverything(
    appId: string,
    connection: McpClientConnection,
    earlier?: McpRemoteCapabilities,
  ): Promise<McpRemoteCapabilities> {
    // An options object of its own for each list, as `limitLists` counts by it
    const request = () => ({ timeout: this.timeoutOf(appId) });
    const [tools, resources, resourceTemplates, prompts] = await Promise.all([
      this.listToolsInternal(appId, connection, request(), earlier?.tools),
      this.listResourcesInternal(appId, connection, request(), earlier?.resources),
      this.listResourceTemplatesInternal(appId, connection, request(), earlier?.resourceTemplates),
      this.listPromptsInternal(appId, connection, request(), earlier?.prompts),
    ]);
    return { tools, resources, resourceTemplates, prompts, fetchedAt: new Date() };
  }

  /**
   * What a remote with `remoteAuth: { mode: 'enterprise' }` lists for the person who calls, asked again once it is older
   * than `maxAgeMs`. It is kept with that person's upstream session, and ends with it.
   */
  async capabilitiesFor(
    appId: string,
    authInfo: Partial<AuthInfo> | undefined,
    maxAgeMs: number,
  ): Promise<McpRemoteCapabilities> {
    let lease: CallerConnectionLease | undefined;
    try {
      lease = await this.connectionFor(appId, {}, authInfo);
      const { connection, session } = lease;
      if (!session?.person) throw new RemoteNotConnectedError(appId);
      const { capabilities } = session;
      if (capabilities && Date.now() - capabilities.fetchedAt.getTime() < maxAgeMs) return capabilities;
      const discovery = (session.discovery ??= new SharedRun({ inRequest: true }));
      const discover = async () => {
        const list = () => this.listEverything(appId, connection, session.capabilities);
        const listed = await withRemoteRequestHeaders(connection.requestScopes, {}, list, authInfo);
        if (session.discovery === discovery) session.capabilities = listed;
        return listed;
      };
      return await this.sharedWork(appId, authInfo, () => discovery.join(discover));
    } catch (error) {
      this.dropLostCallerSession(appId, lease?.connection, error);
      throw this.authFailureOf(appId, error) ?? this.logged(new RemoteCapabilityDiscoveryError(appId, error as Error));
    } finally {
      lease?.release();
    }
  }

  /** Drops what an enterprise remote listed for each person, so their next request asks it again. */
  forgetCapabilitiesOfPeople(appId: string): void {
    for (const session of this.callerSessions.get(appId)?.values() ?? []) {
      session.capabilities = undefined;
      session.discovery = undefined;
    }
  }

  /** Ends the upstream sessions, and drops the tokens, of the person whose client session ended here. */
  endClientSession(clientSessionId: string): void {
    for (const [appId, source] of this.enterpriseSources) {
      for (const [key, session] of this.callerSessions.get(appId) ?? []) {
        if (session.clientSessionId === clientSessionId) this.endPersonSession(appId, key, source);
      }
      // Also those of a person whose upstream session was closed before
      source.endClientSession(clientSessionId);
    }
  }

  private endPersonSession(appId: string, key: string, source: RemoteEnterpriseTokenSource): void {
    const sessions = this.callerSessions.get(appId);
    const session = sessions?.get(key);
    if (session) {
      sessions?.delete(key);
      this.retireCallerSession(appId, session);
    }
    source.forget(key);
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
    signal?: AbortSignal,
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
    let hasWaited = false;
    let listed = this.capabilities.get(appId);

    const operation = async (): Promise<CallToolResult> => {
      const startedOn = this.getConnection(appId);
      const startTime = Date.now();
      let connection: McpClientConnection | undefined;
      // That of the connection the call starts on: `reconnect()` gives the next one its own
      const breaker = this.options.enableCircuitBreaker ? this.circuitBreakerManager.getBreaker(appId) : undefined;

      try {
        // Verify tool exists; an enterprise remote lists its tools per person, and answers for them itself
        const isListed = this.capabilities.get(appId)?.tools.some((t) => t.name === toolName);
        if (!isListed && !this.enterpriseSources.has(appId)) {
          throw new RemoteToolNotFoundError(appId, toolName);
        }

        const lease = await this.connectionFor(appId, callerHeaders, authContext?.authInfo);
        listed = lease.session?.capabilities ?? listed;
        const callerConnection = (connection = lease.connection);
        const result = await this.withinTimeout(
          appId,
          toolName,
          (allowMs) =>
            withRemoteAnswer(
              callerConnection.requestScopes,
              callerHeaders,
              () =>
                callerConnection.client.callTool(
                  { name: toolName, arguments: args },
                  {
                    signal,
                    ...this.waitingOptions(appId, callerConnection, authContext, (ms) => {
                      hasWaited = true;
                      allowMs(ms);
                    }),
                  },
                ),
              authContext?.authInfo,
            ),
          lease.release,
        );

        // Update heartbeat
        callerConnection.lastHeartbeat = new Date();

        const durationMs = Date.now() - startTime;
        this.logger.debug(`Tool ${toolName} on ${appId} completed in ${durationMs}ms`);

        // Record success for circuit breaker and health check
        breaker?.recordSuccess();
        if (this.isSharedConnection(appId, startedOn)) this.healthCheckManager.getChecker(appId)?.markHealthy();

        // The result can be either CallToolResult with content, or a CompatibilityCallToolResult with toolResult
        // We normalize it to CallToolResult format
        return result as unknown as CallToolResult;
      } catch (error) {
        if (isRemoteFailure(error) && !signal?.aborted)
          void this.countFailure(appId, error as Error, startedOn, breaker);

        this.dropLostCallerSession(appId, connection, error);
        if (this.isSharedConnection(appId, connection)) {
          // The gateway's own check tells a session the remote ended from a call it refused
          if (isSessionRefusal(error)) void this.healthCheckManager.getChecker(appId)?.check();
          if (isConnectionError(error as Error) && this.options.enableAutoReconnect) this.scheduleAutoReconnect(appId);
        }

        if (error instanceof RemoteToolNotFoundError) {
          throw error;
        }
        if (error instanceof RemoteTimeoutError) {
          throw error;
        }
        throw (
          this.authFailureOf(appId, error) ??
          this.logged(new RemoteToolExecutionError(appId, toolName, error as Error, this.urlOf(appId)))
        );
      }
    };

    // Execute with retry if enabled
    if (this.options.enableRetry) {
      return withRetry(operation, {
        ...this.retryOptionsFor(appId),
        isRetryable: (error) => {
          // The tool runs as a task, or its question was answered: another call would run it, or ask, a second time
          if (hasWaited || signal?.aborted) return false;
          if (error instanceof RemoteToolNotFoundError || error instanceof CircuitOpenError) return false;
          const failure = error instanceof RemoteToolExecutionError ? (error.originalError ?? error) : error;
          return surelyDidNotRun(failure) || (mayRunTwice(listed, toolName) && isTransientError(failure));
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
  async readResource(
    appId: string,
    uri: string,
    authContext?: McpRemoteAuthContext,
    signal?: AbortSignal,
  ): Promise<ReadResourceResult> {
    this.logger.debug(`Reading resource ${uri} from ${appId}`);

    this.getConnection(appId);
    const startTime = Date.now();
    let connection: McpClientConnection | undefined;

    try {
      const callerHeaders = await this.callerHeaders(appId, authContext);
      const lease = await this.connectionFor(appId, callerHeaders, authContext?.authInfo);
      const callerConnection = (connection = lease.connection);
      const result = await this.withinTimeout(
        appId,
        uri,
        (allowMs) =>
          withRemoteAnswer(
            callerConnection.requestScopes,
            callerHeaders,
            () =>
              callerConnection.client.readResource(
                { uri },
                { signal, ...this.waitingOptions(appId, callerConnection, authContext, allowMs) },
              ),
            authContext?.authInfo,
          ),
        lease.release,
      );

      // Update heartbeat
      callerConnection.lastHeartbeat = new Date();

      const durationMs = Date.now() - startTime;
      this.logger.debug(`Resource ${uri} from ${appId} read in ${durationMs}ms`);

      return result;
    } catch (error) {
      this.dropLostCallerSession(appId, connection, error);
      if (error instanceof RemoteTimeoutError) throw error;
      // Check if it's a not found error
      const errorMessage = (error as Error).message?.toLowerCase() || '';
      if (errorMessage.includes('not found') || errorMessage.includes('404')) {
        throw new RemoteResourceNotFoundError(appId, uri);
      }
      throw (
        this.authFailureOf(appId, error) ??
        this.logged(new RemoteResourceReadError(appId, uri, error as Error, this.urlOf(appId)))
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
    signal?: AbortSignal,
  ): Promise<GetPromptResult> {
    this.logger.debug(`Getting prompt ${promptName} from ${appId}`);

    this.getConnection(appId);
    const startTime = Date.now();
    let connection: McpClientConnection | undefined;

    try {
      // Verify prompt exists
      const isListed = this.capabilities.get(appId)?.prompts.some((p) => p.name === promptName);
      if (!isListed && !this.enterpriseSources.has(appId)) {
        throw new RemotePromptNotFoundError(appId, promptName);
      }

      const callerHeaders = await this.callerHeaders(appId, authContext);
      const lease = await this.connectionFor(appId, callerHeaders, authContext?.authInfo);
      const callerConnection = (connection = lease.connection);
      const result = await this.withinTimeout(
        appId,
        promptName,
        (allowMs) =>
          withRemoteAnswer(
            callerConnection.requestScopes,
            callerHeaders,
            () =>
              callerConnection.client.getPrompt(
                { name: promptName, arguments: args },
                { signal, ...this.waitingOptions(appId, callerConnection, authContext, allowMs) },
              ),
            authContext?.authInfo,
          ),
        lease.release,
      );

      // Update heartbeat
      callerConnection.lastHeartbeat = new Date();

      const durationMs = Date.now() - startTime;
      this.logger.debug(`Prompt ${promptName} from ${appId} retrieved in ${durationMs}ms`);

      return result;
    } catch (error) {
      this.dropLostCallerSession(appId, connection, error);
      if (error instanceof RemotePromptNotFoundError || error instanceof RemoteTimeoutError) {
        throw error;
      }
      throw (
        this.authFailureOf(appId, error) ??
        this.logged(new RemotePromptGetError(appId, promptName, error as Error, this.urlOf(appId)))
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
   * Resolve authentication headers for a remote request
   */
  async resolveAuthHeaders(
    appId: string,
    authConfig: McpRemoteAuthConfig | undefined,
    gatewayAuthInfo?: AuthInfo,
  ): Promise<Record<string, string>> {
    if (!authConfig) {
      return {};
    }

    switch (authConfig.mode) {
      case 'static':
        return this.buildAuthHeaders(appId, authConfig.credentials);

      case 'forward': {
        const token = authConfig.tokenClaim
          ? decodeJwtPayloadSafe(gatewayAuthInfo?.token)?.[authConfig.tokenClaim]
          : gatewayAuthInfo?.token;
        if (typeof token !== 'string' || token.length === 0) {
          throw new RemoteAuthError(appId, 'the caller has no token to forward (remoteAuth mode "forward")');
        }
        const headerName = authConfig.headerName || 'Authorization';
        return { [headerName]: `Bearer ${token}` };
      }

      case 'mapped': {
        let credentials: McpStaticCredentials | undefined;
        try {
          credentials = await authConfig.mapper(gatewayAuthInfo);
        } catch (error) {
          this.logger.warn(`The remoteAuth mapper of ${appId} failed: ${(error as Error).message}`);
          const reason = error instanceof PublicMcpError ? `: ${error.getPublicMessage()}` : '';
          throw new RemoteAuthError(appId, `the remoteAuth mapper failed${reason}`);
        }
        if (!credentials?.value) {
          throw new RemoteAuthError(appId, 'the remoteAuth mapper gave no credentials for the caller');
        }
        return this.buildAuthHeaders(appId, credentials);
      }

      case 'oauth': {
        const oauth = this.tokenSources.get(appId)?.source;
        return oauth instanceof RemoteOAuthTokenSource ? { Authorization: await oauth.authorization() } : {};
      }

      case 'wag':
      case 'enterprise':
        // The connection's fetch adds the token to each request, in the scheme it is bound to
        return {};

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
    const { cause } = (error ?? {}) as { cause?: unknown };
    if (cause instanceof RemoteAuthError) return cause;
    return remoteHttpFailureOf(error)?.status === 401
      ? new RemoteAuthError(appId, 'the remote server refused the credentials (HTTP 401)')
      : undefined;
  }

  /** `failure`, after writing its cause to the log: the client reads only that the call failed. */
  private logged<T extends Error & { appId: string; originalError?: Error }>(failure: T): T {
    this.logger.warn(failure.message, { cause: callFailureText(failure.originalError, this.urlOf(failure.appId)) });
    return failure;
  }

  /** Per-caller WAG identities need the stateless revision, set explicitly: `auto` asks for a grant before it knows. */
  private requireStatelessForCallerIdentity(request: McpConnectRequest): void {
    if (request.auth?.mode !== 'wag' || request.auth.identity === undefined) return;
    const httpOptions = request.transportOptions as McpHttpTransportOptions | undefined;
    if (request.transportType === 'http' && httpOptions?.protocolVersion === '2026-07-28') return;
    throw new InternalMcpError(
      'remoteAuth.identity needs a remote on MCP 2026-07-28, set as transportOptions.protocolVersion "2026-07-28" ' +
        '("auto" would send a grant to a remote before knowing it serves that revision): a session would be opened ' +
        'for one identity and refused for the others',
      'UNSUPPORTED_REMOTE_AUTH',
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

  /** The address of a remote app, or an empty text when it has none. */
  urlOf(appId: string): string {
    return this.configs.get(appId)?.url ?? '';
  }

  /** The headers one call adds for its caller: the ones it names, and a forwarded token or mapped credentials. */
  private async callerHeaders(appId: string, authContext?: McpRemoteAuthContext): Promise<Record<string, string>> {
    const auth = this.configs.get(appId)?.auth;
    const fromCaller =
      auth?.mode === 'forward' || auth?.mode === 'mapped'
        ? await this.resolveAuthHeaders(appId, auth, authContext?.authInfo as AuthInfo | undefined)
        : {};
    return { ...authContext?.headers, ...fromCaller };
  }

  /**
   * The connection a call runs on: the caller's own in enterprise mode, and in forward or mapped mode over session
   * transports; else the shared one.
   */
  private async connectionFor(
    appId: string,
    callerHeaders: Record<string, string>,
    authInfo: Partial<AuthInfo> | undefined,
  ): Promise<CallerConnectionLease> {
    const shared = this.getConnection(appId);
    const request = this.configs.get(appId);
    const auth = request?.auth;
    const source = this.enterpriseSources.get(appId);
    if (request && source) return this.connectionOfPerson(request, source, callerHeaders, authInfo);
    if (!request || shared.transport === undefined || (auth?.mode !== 'forward' && auth?.mode !== 'mapped')) {
      return { connection: shared, release: () => undefined };
    }
    // Header order does not name another caller
    const headers = Object.entries(callerHeaders).sort(([a], [b]) => (a < b ? -1 : 1));
    const key = sha256Hex(JSON.stringify([questionSubjectOf(authInfo) ?? '', headers]));
    return this.callerSession(appId, key, () => ({
      connection: this.openCallerSession(request, callerHeaders, authInfo),
      headers: callerHeaders,
      inFlight: 0,
    }));
  }

  /** A person's own connection to an enterprise remote, which only their sign-in opens and whose requests carry its token. */
  private async connectionOfPerson(
    request: McpConnectRequest,
    source: RemoteEnterpriseTokenSource,
    callerHeaders: Record<string, string>,
    authInfo: Partial<AuthInfo> | undefined,
  ): Promise<CallerConnectionLease> {
    const { appId } = request;
    const person = signedInPersonOf(appId, authInfo);
    source.keepClientSession(person);
    this.endOverSessions(appId, source);
    await source.assertSignedIn(person).catch((error: unknown) => {
      this.endPersonSession(appId, person.key, source);
      throw error;
    });
    const open = (): CallerSession => ({
      connection: this.openCallerSession(request, callerHeaders, person.authInfo, source.tokensOf(person)),
      headers: callerHeaders,
      inFlight: 0,
      person,
      clientSessionId: authInfo?.sessionId,
    });
    const lease = await this.sharedWork(appId, authInfo, () => this.callerSession(appId, person.key, open));
    if (lease.session && authInfo?.sessionId) lease.session.clientSessionId = authInfo.sessionId;
    return lease;
  }

  /**
   * Work that the calls of one person wait for together, in the client session of the call that began it. When that one
   * ends, a call of another client session has it done once more in its own.
   */
  private async sharedWork<T>(
    appId: string,
    authInfo: Partial<AuthInfo> | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      return await work();
    } catch (error) {
      const isEnded = this.authFailureOf(appId, error)?.signIn === 'ended';
      if (!isEnded || this.enterpriseSources.get(appId)?.hasEnded(authInfo?.sessionId) !== false) throw error;
      return work();
    }
  }

  /** Ends the upstream sessions of people whose sign-in here has ended. */
  private endOverSessions(appId: string, source: RemoteEnterpriseTokenSource): void {
    const now = Date.now();
    for (const [key, { person }] of this.callerSessions.get(appId) ?? []) {
      if (person && person.endsAt <= now) this.endPersonSession(appId, key, source);
    }
  }

  /** The upstream session kept under `key`, held for one operation; `open` makes it when there is none that is connected. */
  private async callerSession(appId: string, key: string, open: () => CallerSession): Promise<CallerConnectionLease> {
    for (;;) {
      const sessions = this.admittingCallerSessions(appId);
      const cached = sessions.get(key);
      if (!cached) break;
      // Marked most recently used; a pending entry stays in the map while awaited, so concurrent calls share it
      sessions.delete(key);
      sessions.set(key, cached);
      const lease = await this.holdCallerSession(appId, cached);
      if (lease.connection.status === 'connected') return lease;
      lease.release();
      if (this.callerSessions.get(appId)?.get(key) === cached) {
        sessions.delete(key);
        this.retireCallerSession(appId, cached);
      }
    }

    const sessions = this.admittingCallerSessions(appId);
    const session = open();
    sessions.set(key, session);
    session.connection.catch(() => {
      if (sessions.get(key) === session) sessions.delete(key);
    });
    const lease = this.holdCallerSession(appId, session);
    this.trimCallerSessions(appId);
    return lease;
  }

  /** Counts one operation on `session` until its lease is released. */
  private async holdCallerSession(appId: string, session: CallerSession): Promise<CallerConnectionLease> {
    session.inFlight++;
    const release = () => {
      session.inFlight--;
      if (session.inFlight > 0) return;
      if (!session.retired) return this.trimCallerSessions(appId);
      const retired = this.retiredCallerSessions.get(appId);
      if (!retired?.delete(session)) return;
      if (retired.size === 0) this.retiredCallerSessions.delete(appId);
      this.closeDetachedCallerSession(appId, session);
    };
    try {
      return { connection: await session.connection, session, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  /** Closes the least recently used idle sessions past `remoteAuth.maxSessions`; a busy session stays. */
  private trimCallerSessions(appId: string): void {
    const sessions = this.callerSessions.get(appId);
    const auth = this.configs.get(appId)?.auth;
    if (!sessions || !auth) return;
    const maxSessions = ('maxSessions' in auth ? auth.maxSessions : undefined) ?? DEFAULT_CALLER_SESSIONS;
    for (const [key, session] of sessions) {
      if (sessions.size <= maxSessions) break;
      if (session.inFlight > 0) continue;
      sessions.delete(key);
      this.closeDetachedCallerSession(appId, session);
    }
  }

  /** Takes a session that lost its connection out of use; it closes once no operation runs on it. */
  private retireCallerSession(appId: string, session: CallerSession): void {
    if (session.inFlight === 0) return this.closeDetachedCallerSession(appId, session);
    session.retired = true;
    const retired = this.retiredCallerSessions.get(appId) ?? new Set<CallerSession>();
    this.retiredCallerSessions.set(appId, retired);
    retired.add(session);
  }

  /** A remote's caller sessions, while it is connected and not disconnecting. */
  private admittingCallerSessions(appId: string): Map<string, CallerSession> {
    this.getConnection(appId);
    if (this.closingCallerSessions.has(appId)) throw new RemoteNotConnectedError(appId);
    let sessions = this.callerSessions.get(appId);
    if (!sessions) {
      sessions = new Map();
      this.callerSessions.set(appId, sessions);
    }
    return sessions;
  }

  /** Opens an upstream session for one caller: its `initialize` already carries the caller's credentials. */
  private async openCallerSession(
    request: McpConnectRequest,
    callerHeaders: Record<string, string>,
    authInfo: Partial<AuthInfo> | undefined,
    tokens?: RemoteTokenSource,
  ): Promise<McpClientConnection> {
    const headers = await this.connectionHeaders(request);
    const requestScopes = createRemoteRequestScopes();
    const open = async (): Promise<McpClientConnection> => {
      const stateless = tokens && (await this.tryConnect2026(request, headers, requestScopes, tokens));
      if (stateless) return stateless;
      const { client, transport } = await this.openSessionClient(request, headers, requestScopes, tokens);
      return {
        client,
        transport,
        requestScopes,
        status: 'connected',
        connectedAt: new Date(),
        lastHeartbeat: new Date(),
        capabilities: client.getServerCapabilities(),
      };
    };
    const connection = await withRemoteRequestHeaders(requestScopes, callerHeaders, open, authInfo).catch(
      (error: unknown) => {
        requestScopes.unregister();
        throw error;
      },
    );
    this.logger.debug(`Opened an upstream session of ${request.appId} for one caller`);
    return connection;
  }

  /** Ends one caller's upstream session at the remote, with the credentials it was opened with, and closes it. */
  private async closeCallerSession(appId: string, session: CallerSession): Promise<void> {
    try {
      const connection = await session.connection;
      // The end request below can still use it
      connection.requestScopes.unregister();
      const transport = connection.transport as { terminateSession?: () => Promise<void> } | undefined;
      const ending = withRemoteRequestHeaders(connection.requestScopes, session.headers, async () => {
        await transport?.terminateSession?.();
      }).catch(() => undefined);
      // A remote that never answers the end request does not hold the close; closing the client cancels it
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.min(this.timeoutOf(appId), CALLER_SESSION_END_MAX_MS));
      });
      await Promise.race([ending, deadline]).finally(() => clearTimeout(timer));
      await connection.client.close();
    } catch (error) {
      this.logger.debug(`Closing an upstream session of ${appId} failed: ${this.failureText(appId, error)}`);
    }
  }

  /** Closes a session already out of the remote's map, so that `disconnect` still awaits it. */
  private closeDetachedCallerSession(appId: string, session: CallerSession): void {
    const pending = this.pendingCallerCloses.get(appId) ?? new Set<Promise<void>>();
    this.pendingCallerCloses.set(appId, pending);
    const closing = this.closeCallerSession(appId, session).finally(() => {
      pending.delete(closing);
      if (pending.size === 0 && this.pendingCallerCloses.get(appId) === pending) this.pendingCallerCloses.delete(appId);
    });
    pending.add(closing);
  }

  /** Closes every caller session of a remote, and awaits the closes of sessions it already let go. */
  private async closeCallerSessions(appId: string): Promise<void> {
    const sessions = [
      ...(this.callerSessions.get(appId)?.values() ?? []),
      ...(this.retiredCallerSessions.get(appId) ?? []),
    ];
    this.callerSessions.delete(appId);
    this.retiredCallerSessions.delete(appId);
    const pending = [...(this.pendingCallerCloses.get(appId) ?? [])];
    await Promise.all([...sessions.map((session) => this.closeCallerSession(appId, session)), ...pending]);
  }

  /** Whether a call ran on the remote's own connection, or on none, and not on its caller's session. */
  private isSharedConnection(appId: string, connection: McpClientConnection | undefined): boolean {
    return connection === undefined || connection === this.connections.get(appId);
  }

  /** Marks a caller session that `error` says is lost, so the caller's next call opens a new one. */
  private dropLostCallerSession(appId: string, connection: McpClientConnection | undefined, error: unknown): void {
    if (!connection || this.isSharedConnection(appId, connection)) return;
    if (isConnectionError(error as Error) || isSessionRefusal(error)) connection.status = 'error';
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

  /** The token source of a remote with `remoteAuth` mode `oauth` or `wag`, kept only while its URL and `remoteAuth` stay. */
  private setUpTokenSource(request: McpConnectRequest): void {
    const { appId, url, auth } = request;
    const existing = this.tokenSources.get(appId);
    if (existing?.url === url && existing.auth === auth) return;
    this.tokenSources.delete(appId);
    const source = this.tokenSourceFor(request);
    if (source) this.tokenSources.set(appId, { source, url, auth });
  }

  private tokenSourceFor(request: McpConnectRequest): RemoteTokenSource | undefined {
    const { appId, auth } = request;
    if (auth?.mode === 'wag') return new RemoteWagTokenSource(appId, request.url, auth, { logger: this.logger });
    if (auth?.mode !== 'oauth') return undefined;
    const { clientId, clientSecret, clientKey, signClientAssertion } = auth;
    const credential = clientSecret ?? clientKey ?? signClientAssertion;
    if (clientId === undefined || credential === undefined) {
      this.logger.warn(`remoteAuth oauth for ${appId} has no clientId and clientSecret, so no credentials are sent`);
      return undefined;
    }
    return new RemoteOAuthTokenSource(appId, request.url, { ...auth, clientId }, this.logger);
  }

  /** The `fetch` a transport to the remote sends through, with the connection's access token when it has one. */
  private remoteFetchOf(
    request: McpConnectRequest,
    headers: Record<string, string> | undefined,
    requestScopes: RemoteRequestScopes,
    tokens = this.tokenSources.get(request.appId)?.source,
  ): typeof fetch {
    const { appId, auth } = request;
    const fromRemoteAuth = auth?.mode === 'static' ? this.buildAuthHeaders(appId, auth.credentials) : {};
    const credentials = Object.entries(headers ?? {})
      .filter(([name]) => name in fromRemoteAuth || isCredentialName(name))
      .map(([, value]) => value);
    return createRemoteRequestFetch(requestScopes, headers !== undefined, tokens, credentials);
  }

  /** How a protocol 2026-07-28 connection waits for tasks and answers on behalf of one caller; a session has neither. */
  private waitingOptions(
    appId: string,
    connection: McpClientConnection,
    authContext: McpRemoteAuthContext | undefined,
    onWait: (ms: number) => void,
  ): McpRemoteCallOptions | undefined {
    if (connection.transport !== undefined) return undefined;
    const maxWaitMs = this.configs.get(appId)?.client?.maxWaitMs ?? DEFAULT_REMOTE_MAX_WAIT_MS;
    return {
      call: { appId, authInfo: authContext?.authInfo },
      onLongWait: () => onWait(maxWaitMs + this.timeoutOf(appId)),
    };
  }

  /** Milliseconds one request to `appId` may take: its `transportOptions.timeout`, else 30 seconds. */
  private timeoutOf(appId: string): number {
    return (this.configs.get(appId)?.transportOptions as McpHttpTransportOptions | undefined)?.timeout ?? 30000;
  }

  /**
   * Runs `run` within the app's timeout (`RemoteTimeoutError`); `settled` runs when the request itself ends. `run` can
   * allow itself more time from now on, for a wait that is longer than a request.
   */
  private async withinTimeout<T>(
    appId: string,
    operation: string,
    run: (allowMs: (ms: number) => void) => Promise<T>,
    settled?: () => void,
  ): Promise<T> {
    let callOff: (() => void) | undefined;
    let expire: (ms: number) => void = () => undefined;
    const allowMs = (ms: number) => {
      callOff?.();
      callOff = runAfter(ms, () => expire(ms));
    };
    const timedOut = new Promise<never>((_, reject) => {
      expire = (ms) => reject(new RemoteTimeoutError(appId, operation, ms));
    });
    let running: Promise<T>;
    try {
      running = run(allowMs);
    } catch (error) {
      settled?.();
      throw error;
    }
    // After the request's own timer, which ends first then: a timeout of the call itself would be tried again
    allowMs(this.timeoutOf(appId));
    if (settled) void running.then(settled, settled);
    return Promise.race([running, timedOut]).finally(() => callOff?.());
  }

  /** A client connected to the remote over a session transport: Streamable HTTP, else SSE when the app allows it. */
  private async openSessionClient(
    request: McpConnectRequest,
    headers: Record<string, string> | undefined,
    requestScopes: RemoteRequestScopes,
    tokens?: RemoteTokenSource,
  ): Promise<{ client: InstanceType<ProtocolClientModule['Client']>; transport: Transport }> {
    const { appId } = request;
    const protocolClient = await loadProtocolClient();
    let transport = this.createTransport(protocolClient, request, headers, requestScopes, tokens);
    const client = new protocolClient.Client(
      { name: this.options.clientName, version: this.options.clientVersion },
      {
        capabilities: allCapabilitiesFor(request, 'session'),
        jsonSchemaValidator: answerValidatorOf(`The remote app "${appId}"`, this.logger),
        listMaxPages: MAX_LIST_PAGES,
      },
    );
    limitLists(client, listLimitsOf(request));
    try {
      await this.connectWithin(appId, client, transport);
    } catch (connectError) {
      if (!this.shouldFallbackToSSE(request) || connectError instanceof RemoteAuthError) throw connectError;
      this.logger.debug(
        `Streamable HTTP connection failed for ${appId}: ${this.failureText(appId, connectError)}. ` +
          `Falling back to SSE transport.`,
      );
      transport = this.createFallbackSSETransport(protocolClient, request, headers, requestScopes, tokens);
      await this.connectWithin(appId, client, transport);
    }
    return { client, transport };
  }

  /** Connects `client` over `transport` within the app's timeout; a connection that times out is closed. */
  private async connectWithin(
    appId: string,
    client: InstanceType<ProtocolClientModule['Client']>,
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
    tokens?: RemoteTokenSource,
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
    const remoteFetch = this.remoteFetchOf(request, headers, requestScopes, tokens);
    const requestTimeoutMs = this.timeoutOf(request.appId);
    const negotiated = await negotiateRemoteProtocol(request.url, httpOptions?.protocolVersion, headers, remoteFetch, {
      requestTimeoutMs,
    });
    if (negotiated !== '2026-07-28') return undefined;

    const adapter = new McpStatelessClientAdapter(
      {
        url: request.url,
        clientInfo: { name: this.options.clientName, version: this.options.clientVersion },
        capabilities: allCapabilitiesFor(request, '2026-07-28'),
        headers,
        fetchImpl: remoteFetch,
        requestTimeoutMs,
        listLimits: listLimitsOf(request),
      },
      request.client,
    );
    await adapter.connect();

    return {
      // The adapter implements the methods of `McpRemoteClient` with its
      // results typed `unknown`: the cast keeps `McpClientConnection` from
      // having to become a union type that every consumer would then narrow.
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
    tokens?: RemoteTokenSource,
  ): Transport {
    const { transportType, url } = request;
    const options = {
      requestInit: headers ? { headers } : undefined,
      fetch: withAnswerLimit(this.remoteFetchOf(request, headers, requestScopes, tokens)),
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
    tokens?: RemoteTokenSource,
  ): Transport {
    return new SSEClientTransport(new URL(request.url), {
      requestInit: headers ? { headers } : undefined,
      fetch: withAnswerLimit(this.remoteFetchOf(request, headers, requestScopes, tokens)),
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
    earlier: Tool[] | undefined,
  ): Promise<Tool[]> {
    try {
      return await this.listWithin(appId, 'tools/list', async (cursor) => {
        const result = await connection.client.listTools(cursor ? { cursor } : undefined, request);
        return { items: result.tools, nextCursor: result.nextCursor };
      });
    } catch (error) {
      return this.notListed(appId, 'tools', error, earlier);
    }
  }

  private async listResourcesInternal(
    appId: string,
    connection: McpClientConnection,
    request: { timeout: number },
    earlier: Resource[] | undefined,
  ): Promise<Resource[]> {
    try {
      return await this.listWithin(appId, 'resources/list', async (cursor) => {
        const result = await connection.client.listResources(cursor ? { cursor } : undefined, request);
        return { items: result.resources, nextCursor: result.nextCursor };
      });
    } catch (error) {
      return this.notListed(appId, 'resources', error, earlier);
    }
  }

  private async listResourceTemplatesInternal(
    appId: string,
    connection: McpClientConnection,
    request: { timeout: number },
    earlier: ResourceTemplate[] | undefined,
  ): Promise<ResourceTemplate[]> {
    try {
      return await this.listWithin(appId, 'resources/templates/list', async (cursor) => {
        const result = await connection.client.listResourceTemplates(cursor ? { cursor } : undefined, request);
        return { items: result.resourceTemplates, nextCursor: result.nextCursor };
      });
    } catch (error) {
      return this.notListed(appId, 'resource templates', error, earlier);
    }
  }

  private async listPromptsInternal(
    appId: string,
    connection: McpClientConnection,
    request: { timeout: number },
    earlier: Prompt[] | undefined,
  ): Promise<Prompt[]> {
    try {
      return await this.listWithin(appId, 'prompts/list', async (cursor) => {
        const result = await connection.client.listPrompts(cursor ? { cursor } : undefined, request);
        return { items: result.prompts, nextCursor: result.nextCursor };
      });
    } catch (error) {
      return this.notListed(appId, 'prompts', error, earlier);
    }
  }

  /** Every page of a list, within the remote's `maxListEntries` and `maxListBytes`. */
  private listWithin<T>(
    appId: string,
    method: string,
    fetchPage: (cursor: string | undefined) => Promise<{ items: T[] | undefined; nextCursor?: string }>,
  ): Promise<T[]> {
    return listAllPages(method, fetchPage, undefined, listLimitsOf(this.configs.get(appId)));
  }

  /**
   * An empty list, after logging why the remote gave none, or the earlier one in place of one too long to keep. A
   * person's lists are not kept when the remote or a sign-in failed.
   */
  private notListed<T>(appId: string, kind: string, error: unknown, earlier: T[] = []): T[] {
    if (error instanceof ListTooLongError) {
      const option = error.limit === 'maxEntries' ? 'maxListEntries' : 'maxListBytes';
      this.logger.warn(
        `The ${kind} of remote "${appId}" are left as they were listed before (${earlier.length}): ${error.message}. ` +
          `Where that is its real size, raise transportOptions.${option}`,
      );
      return earlier;
    }
    const failed = isRemoteFailure(error) || this.authFailureOf(appId, error) !== undefined;
    if (failed && this.enterpriseSources.has(appId)) throw error;
    this.logger.warn(`Failed to list ${kind}: ${this.failureText(appId, error)}`);
    return [];
  }

  private failureText(appId: string, error: unknown): string {
    return connectionFailureText(error as Error, this.urlOf(appId));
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

  private buildAuthHeaders(appId: string, credentials: McpStaticCredentials): Record<string, string> {
    if (!/\S/.test(credentials.value ?? '')) {
      throw new RemoteAuthError(appId, 'the value of its remoteAuth credentials is empty or blank');
    }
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
    // An enterprise remote has no connection of its own, and each person's next call opens theirs
    if (this.enterpriseSources.has(appId)) return;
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
   * Counts a failed call for the circuit breaker and the health of its remote. A call can end without an answer for its
   * arguments alone, such as one that runs past `timeout`: it counts when the gateway's own check of the remote fails too.
   * It counts for the connection it `startedOn`, whose `breaker` is given; one made since then has its own.
   */
  private async countFailure(
    appId: string,
    error: Error,
    startedOn: McpClientConnection,
    breaker: CircuitBreaker | undefined,
  ): Promise<void> {
    if (!this.isSharedConnection(appId, startedOn)) return;
    const checker = this.healthCheckManager.getChecker(appId);
    if (remoteHttpFailureOf(error)) checker?.markUnhealthy(error);
    // No check of its own tells whether the arguments of this person's call were the cause
    else if (this.enterpriseSources.has(appId)) return;
    else if (checker && (await checker.check()).consecutiveFailures === 0) return;
    breaker?.recordFailure(error);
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
      await connection.client.listTools(undefined, {}).catch((error: unknown) => {
        // The remote answers, and its list is refused where it is used
        if (error instanceof ListTooLongError) return;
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
