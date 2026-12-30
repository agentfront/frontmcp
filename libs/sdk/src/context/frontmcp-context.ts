/**
 * FrontMcpContext - Unified context for FrontMCP
 *
 * Single point of truth for all request-related data, combining session and request state.
 * Flows through the entire async execution chain via AsyncLocalStorage.
 *
 * Access via DI using the FRONTMCP_CONTEXT token:
 * ```typescript
 * const ctx = this.get(FRONTMCP_CONTEXT);
 * console.log(ctx.requestId, ctx.sessionId, ctx.authInfo);
 * ```
 */

import { isFrontMcpCredentials, type FetchCredentialApplier, type FrontMcpFetchInit } from '@frontmcp/auth';
import { type ZodType } from '@frontmcp/lazy-zod';
import { type AuthInfo, type LoggingLevel } from '@frontmcp/protocol';
import { classifyIpAddress, randomUUID, sha256Hex } from '@frontmcp/utils';

import { type FrontMcpLogger } from '../common/interfaces/logger.interface';
import { type SessionIdPayload } from '../common/types';
import type { FetchEgressOptionsInterface } from '../common/types/options/outbound-fetch';
import { type ElicitOptions, type ElicitResult } from '../elicitation';
import { checkedElicitAnswer } from '../elicitation/helpers/checked-elicit-answer';
import { InvalidInputError } from '../errors/mcp.error';
import type { AIPlatformType, ClientInfo } from '../notification';
import { SKILLS_ONLY_REQUEST } from '../skill/skill-mode.utils';
import { STATELESS_SESSION_ID } from '../transport/transport.types';
import { getRunningFlow } from './running-flow';
import { generateTraceContext, type TraceContext } from './trace-context';

/** Symbol key for storing pre-resolved elicit result in context store */
const PRE_RESOLVED_ELICIT_KEY = Symbol.for('frontmcp:pre-resolved-elicit');

/** Symbol key for the in-flight MRTR exchange (protocol 2026-07-28) */
const MRTR_EXCHANGE_KEY = Symbol.for('frontmcp:mrtr-exchange');

/** Symbol key for the request-scoped notification sink (protocol 2026-07-28) */
const REQUEST_NOTIFICATION_SINK_KEY = Symbol.for('frontmcp:request-notification-sink');

/**
 * Structural view of the request-scoped notification sink.
 *
 * Typed structurally rather than by importing the transport class so the
 * context module stays free of a dependency on the transport layer.
 */
export interface RequestNotificationSinkRef {
  log(level: LoggingLevel, logger: string | undefined, data: unknown): boolean;
  progress(progress: number, total?: number, message?: string): boolean;
}

/**
 * Structural view of the MRTR exchange stored on the context.
 *
 * Typed structurally rather than by importing `MrtrExchange` so the context
 * module stays free of a dependency on the transport layer.
 */
export interface MrtrExchangeRef {
  /** Whether the client declared the revision itself, rather than the server defaulting to it. */
  readonly clientDeclaredRevision?: boolean;

  /** Whether the client declared support for elicitation in this request. */
  supportsElicitation?(mode?: 'form' | 'url'): boolean;

  /** The keys of the answers this request has, from this round and the ones before. */
  answerKeys?(): string[];

  /** Forgets an answer, in this round and the next ones: when its question is asked again, the client answers anew. */
  forgetAnswer?(key: string): void;

  resolveElicitation(
    pending: {
      message: string;
      requestedSchema: Record<string, unknown>;
      mode?: 'form' | 'url';
      url?: string;
    },
    inputKey?: string,
  ): ElicitResult<unknown>;

  resolveSampling(pending: {
    messages: unknown[];
    maxTokens: number;
    systemPrompt?: string;
    modelPreferences?: Record<string, unknown>;
    temperature?: number;
    stopSequences?: string[];
    includeContext?: 'none' | 'thisServer' | 'allServers';
    metadata?: Record<string, unknown>;
  }): { role: string; content: unknown; model?: string; stopReason?: string };

  resolveRoots(): { roots: Array<{ uri: string; name?: string }> };
}

/**
 * Request metadata extracted from HTTP headers.
 */
export interface RequestMetadata {
  /** User-Agent header */
  userAgent?: string;
  /** Content-Type header */
  contentType?: string;
  /** Accept header */
  accept?: string;
  /** Client IP address (from x-forwarded-for or socket) */
  clientIp?: string;
  /** Custom headers matching x-frontmcp-* pattern */
  customHeaders: Record<string, string>;
  /**
   * The server's public base URL as this HTTP request reached it: `FRONTMCP_PUBLIC_URL` when set,
   * else the request's scheme and `Host` (`X-Forwarded-*` only behind a trusted proxy). Unset
   * outside an HTTP request.
   */
  serverUrl?: string;
}

/**
 * Configuration for the context.
 */
export interface FrontMcpContextConfig {
  /** Origins that fetch() may send the caller's access token to (default: none) */
  forwardCallerTokenTo?: string[];
  /** Origins that fetch() may send the request's x-frontmcp-* headers to (default: none) */
  forwardCustomHeadersTo?: string[];
  /** Auto-inject tracing headers in fetch requests (default: true) */
  autoInjectTracingHeaders?: boolean;
  /** Default fetch request timeout in milliseconds (default: 30000) */
  requestTimeout?: number;
  /** Where fetch() may connect (default: anywhere) */
  egress?: FetchEgressOptionsInterface;
}

/**
 * Arguments for creating a FrontMcpContext.
 */
export interface FrontMcpContextArgs {
  /** Optional request ID (generated if not provided) */
  requestId?: string;
  /**
   * The request this context is a copy of (see {@link FrontMcpContext.originId}).
   * @internal
   */
  originId?: string;
  /** Optional trace context (generated if not provided) */
  traceContext?: TraceContext;
  /** Session identifier (required) */
  sessionId: string;
  /** Authentication information (can be partial, progressively populated) */
  authInfo?: Partial<AuthInfo>;
  /** Scope identifier (required) */
  scopeId: string;
  /** Optional timestamp (defaults to Date.now()) */
  timestamp?: number;
  /** Optional request metadata */
  metadata?: RequestMetadata;
  /** Optional configuration */
  config?: FrontMcpContextConfig;
  /**
   * The hosting platform's per-request bindings object (a Cloudflare Worker's `env`, or the
   * `workerEnv` a direct call passes). Present only when the runtime or caller supplies one.
   */
  platformEnv?: unknown;
  /**
   * Whether the context is no request, but holds `platformEnv` for work that every caller shares (see
   * {@link FrontMcpContext.forSharedWork}).
   * @internal
   */
  bindingsOnly?: boolean;
  /**
   * The incoming HTTP request whose caller the server's auth has not admitted yet. Only the HTTP entry
   * points set it: any other context is the server process's own, and its caller is authorized.
   * @internal
   */
  unverifiedRequest?: Record<string, unknown>;
  /**
   * The server made the request itself, for a caller a record names or for nobody, so it has no credentials of a caller
   * to pass on.
   * @internal
   */
  withoutCredentials?: boolean;
}

/**
 * What later work for the caller of a request takes over from it. Keeping it keeps neither the request's context nor the
 * providers built for it.
 * @internal
 */
export interface FollowUpTemplate {
  readonly args: FrontMcpContextArgs;
  readonly contextTokens: ReadonlyMap<unknown, unknown>;
  readonly clientInfo?: ClientInfo;
  readonly platformType?: AIPlatformType;
  readonly sessionMetadata?: SessionIdPayload;
  /** The request asked for skills-only mode, which its later work stays in. */
  readonly skillsOnly: boolean;
  /** The caller admitted for `args.unverifiedRequest` in one of the requests made from it, for those that follow. */
  admitted?: Partial<AuthInfo>;
}

/**
 * Interface for transport access (elicit support).
 * Provides clean API for accessing transport capabilities.
 */
export interface TransportAccessor {
  /**
   * Check if transport supports elicit requests.
   */
  readonly supportsElicit: boolean;

  /**
   * Send an elicit request to the client for interactive input.
   *
   * @param message - Message to display to the user
   * @param requestedSchema - Zod schema for validating the response
   * @param options - Elicit options (mode, ttl, elicitationId)
   * @returns Typed elicit result with status, and content parsed by the schema when the answer is an accepted form
   * @throws ElicitationNotSupportedError if client doesn't support elicitation
   * @throws ElicitationTimeoutError if request times out
   * @throws InvalidInputError if accepted content does not match the schema
   */
  elicit<S extends ZodType>(
    message: string,
    requestedSchema: S,
    options?: ElicitOptions,
  ): Promise<ElicitResult<S extends ZodType<infer O> ? O : unknown>>;
}

// Forward declaration for type reference (avoid circular imports)
type FlowBaseRef = { readonly name: string };
type ScopeRef = { readonly id: string; readonly logger: FrontMcpLogger };
interface TransportRef {
  sendElicitRequest: <S extends ZodType>(
    relatedRequestId: number | string,
    message: string,
    requestedSchema: S,
    options?: ElicitOptions,
  ) => Promise<ElicitResult<S extends ZodType<infer O> ? O : unknown>>;
  readonly type: string;
  /** JSON-RPC request ID for this request - used for elicitation routing */
  readonly jsonRpcRequestId?: number | string;
}

/**
 * Session ID validation constants.
 */

/** Maximum allowed length for session IDs */
export const SESSION_ID_MAX_LENGTH = 2048;

/**
 * Valid characters for session IDs:
 * - Alphanumeric (a-z, A-Z, 0-9)
 * - Hyphen, underscore, period
 * - Colon (for namespaced IDs like "anon:uuid")
 */
export const SESSION_ID_VALID_PATTERN = /^[a-zA-Z0-9\-_.:]+$/;

/**
 * Validate a session ID string.
 *
 * Validates:
 * - Not empty
 * - Maximum length (2048 characters)
 * - Valid characters only (alphanumeric, hyphen, underscore, period, colon)
 *
 * @param value - The session ID to validate
 * @throws InvalidInputError if validation fails (empty, too long, invalid characters)
 */
export function validateSessionId(value: string): void {
  if (!value || value.length === 0) {
    throw new InvalidInputError('Session ID cannot be empty');
  }
  if (value.length > SESSION_ID_MAX_LENGTH) {
    throw new InvalidInputError(`Session ID exceeds maximum length of ${SESSION_ID_MAX_LENGTH} characters`);
  }
  if (!SESSION_ID_VALID_PATTERN.test(value)) {
    throw new InvalidInputError(
      'Session ID contains invalid characters. Allowed: alphanumeric, hyphen, underscore, period, colon',
    );
  }
}

/**
 * FrontMcpContext - Unified context for FrontMCP
 *
 * Provides a single point of truth for all request-related data:
 * - Identity: requestId, sessionId, scopeId
 * - Tracing: W3C trace context
 * - Auth: authentication information (progressively populated)
 * - References: transport, flow, scope (pointers, not copies)
 * - Store: key/value storage for context-scoped data
 * - Fetch: context-aware fetch with auto-injection
 */
export class FrontMcpContext {
  // =====================
  // Identity
  // =====================

  /** Unique request identifier (UUID v4) */
  readonly requestId: string;

  /**
   * Which request this context stands for: its own request id, or for a copy made for later or background work the
   * `originId` of the context it was copied from.
   * @internal
   */
  readonly originId: string;

  /**
   * The session id the request names: over HTTP, the client's `mcp-session-id` header (a fresh `anon:` id when it
   * sends none). Only its length and characters are checked, so it does not prove a session; key per-session state
   * on {@link verifiedSessionId}.
   */
  readonly sessionId: string;

  /** Scope identifier */
  readonly scopeId: string;

  // =====================
  // Tracing
  // =====================

  /** W3C Trace Context or generated trace ID */
  readonly traceContext: TraceContext;

  /** Request start timestamp */
  readonly timestamp: number;

  // =====================
  // Configuration
  // =====================

  /** Context configuration */
  readonly config: Required<Omit<FrontMcpContextConfig, 'egress'>> & Pick<FrontMcpContextConfig, 'egress'>;

  // =====================
  // Metadata
  // =====================

  /** Request metadata (headers, user-agent, etc.) */
  readonly metadata: RequestMetadata;

  /**
   * The hosting platform's bindings object for this request: a Cloudflare Worker's `env`
   * (KV namespaces, D1 databases, R2 buckets, Durable Objects, `[vars]`, secrets), or the
   * `workerEnv` a direct call or client passed. `undefined` otherwise (Node, stdio).
   */
  readonly platformEnv: unknown;

  /**
   * Whether this is no request, but the bindings for shared work alone (see {@link FrontMcpContextArgs.bindingsOnly}).
   * @internal
   */
  readonly bindingsOnly: boolean;

  /**
   * Whether the server made the request itself, without any credentials of a caller (see
   * {@link FrontMcpContextArgs.withoutCredentials}).
   * @internal
   */
  readonly withoutCredentials: boolean;

  // =====================
  // Auth (mutable, progressively populated)
  // =====================

  private _authInfo: Partial<AuthInfo>;
  private _clientInfo?: ClientInfo;
  private _platformType?: AIPlatformType;
  private _sessionMetadata?: SessionIdPayload;
  private _credentialMiddleware?: FetchCredentialApplier;
  private _unverifiedRequest?: Record<string, unknown>;
  /** What this request was made from, when that has an unverified request. */
  private _followUpOf?: FollowUpTemplate;

  // =====================
  // References (pointers)
  // =====================

  private _transport?: TransportRef;
  private _flow?: FlowBaseRef;
  private _scope?: ScopeRef;

  // =====================
  // Storage
  // =====================

  private readonly marks: Map<string, number> = new Map();
  private readonly store: Map<string | symbol, unknown> = new Map();

  // =====================
  // DI Token Storage (for context extensions)
  // =====================

  /**
   * Tokens that should be injected into the provider context.
   * These are registered by auth flows and made available to tools via context extensions.
   */
  private readonly _contextTokens: Map<unknown, unknown> = new Map();

  constructor(args: FrontMcpContextArgs) {
    // Validate session ID
    validateSessionId(args.sessionId);

    this.requestId = args.requestId ?? randomUUID();
    this.originId = args.originId ?? this.requestId;
    this.sessionId = args.sessionId;
    this.scopeId = args.scopeId;
    this.traceContext = args.traceContext ?? generateTraceContext();
    this.timestamp = args.timestamp ?? Date.now();
    this._authInfo = args.authInfo ?? {};
    this._unverifiedRequest = args.unverifiedRequest;
    this.platformEnv = args.platformEnv;
    this.withoutCredentials = args.withoutCredentials ?? false;
    this.bindingsOnly = args.bindingsOnly ?? false;

    // Configuration with defaults
    this.config = {
      forwardCallerTokenTo: toOrigins(args.config?.forwardCallerTokenTo),
      forwardCustomHeadersTo: toOrigins(args.config?.forwardCustomHeadersTo),
      autoInjectTracingHeaders: args.config?.autoInjectTracingHeaders ?? true,
      requestTimeout: args.config?.requestTimeout ?? 30000,
      egress: args.config?.egress,
    };

    // Defensive normalization: ensure customHeaders is always an object
    const metadata = args.metadata;
    this.metadata = {
      ...metadata,
      customHeaders: metadata?.customHeaders ?? {},
    };

    // Initial mark
    this.marks.set('init', this.timestamp);
  }

  // =====================
  // Auth Accessors
  // =====================

  /**
   * Get authentication information.
   * Returns Partial<AuthInfo> because auth info is progressively populated.
   */
  get authInfo(): Partial<AuthInfo> {
    return this._authInfo;
  }

  /**
   * Update auth info after authorization is verified.
   * Can be called multiple times to progressively add fields.
   *
   * @param authInfo - The auth info fields to set/update
   * @internal
   */
  updateAuthInfo(authInfo: Partial<AuthInfo>): void {
    this._authInfo = { ...this._authInfo, ...authInfo };
  }

  /**
   * The incoming HTTP request whose caller the server's auth has not admitted yet; undefined once
   * `session:verify` admits it, and for every context that does not serve an HTTP request.
   * @internal
   */
  get unverifiedRequest(): Record<string, unknown> | undefined {
    return this._unverifiedRequest;
  }

  /**
   * Record the caller the server's auth admitted for this request, with its auth info.
   *
   * @param authInfo - The auth info of the verified authorization
   * @internal
   */
  recordAuthorization(authInfo: Partial<AuthInfo>): void {
    this.updateAuthInfo(authInfo);
    this._unverifiedRequest = undefined;
  }

  /**
   * Record the caller the server's auth admitted for {@link unverifiedRequest}. The follow-up requests after this one
   * start with that caller until its credentials expire.
   *
   * @param authInfo - The auth info of the verified authorization
   * @internal
   */
  admitCaller(authInfo: Partial<AuthInfo>): void {
    this.recordAuthorization(authInfo);
    if (this._followUpOf) this._followUpOf.admitted = authInfo;
  }

  /**
   * The session the server verified for this request; undefined for a request without one (MCP
   * 2026-07-28, the stateless transports, an `mcp-session-id` the server did not accept).
   *
   * Over HTTP that is the session session verification recorded (`authInfo.extra.sessionId`),
   * which it records only for a session the request presented: its `mcp-session-id` header, or the
   * `?sessionId=` a legacy SSE client posts its messages with. Over an in-process transport (stdio,
   * `connect()`, `createDirect()`) it is the session the transport runs the request in.
   */
  get verifiedSessionId(): string | undefined {
    const recorded = this._authInfo.extra?.['sessionId'];
    const verified =
      typeof recorded === 'string' && recorded.length > 0
        ? recorded
        : this._authInfo.sessionId === this.sessionId
          ? this.sessionId
          : undefined;
    return verified === STATELESS_SESSION_ID ? undefined : verified;
  }

  /**
   * The client's self-reported identity, sent with this request (MCP 2026-07-28 `_meta`).
   * Session-based clients report it once at initialize instead; see the notification service.
   */
  get clientInfo(): ClientInfo | undefined {
    return this._clientInfo;
  }

  /** The AI platform detected from this request's client info; undefined when none was recognized. */
  get platformType(): AIPlatformType | undefined {
    return this._platformType;
  }

  /**
   * Record the client info a request carries, if any, and the platform detected from it or from the capabilities the
   * request declares. An `'unknown'` platform is not recorded, so lookups fall back to the session's platform.
   *
   * @internal
   */
  setClientInfo(clientInfo: ClientInfo | undefined, platformType: AIPlatformType): void {
    this._clientInfo = clientInfo;
    this._platformType = platformType === 'unknown' ? undefined : platformType;
  }

  /**
   * Get session metadata (protocol, platform type, node info).
   * Only available after session verification.
   */
  get sessionMetadata(): SessionIdPayload | undefined {
    return this._sessionMetadata;
  }

  /**
   * Update session metadata after session verification.
   *
   * @param metadata - Session metadata from verified session
   * @internal
   */
  updateSessionMetadata(metadata: SessionIdPayload): void {
    this._sessionMetadata = metadata;
  }

  /**
   * Set what applies `credentials: { provider }` in `fetch()`.
   * @internal Set by an execution context's `fetch()` from the request's auth providers.
   */
  setCredentialMiddleware(middleware: FetchCredentialApplier): void {
    this._credentialMiddleware = middleware;
  }

  /** What applies `credentials: { provider }` in `fetch()`, once set. */
  get credentialMiddleware(): FetchCredentialApplier | undefined {
    return this._credentialMiddleware;
  }

  // =====================
  // Reference Accessors
  // =====================

  /**
   * Get transport accessor for elicit support.
   * Returns undefined if no transport is registered.
   */
  get transport(): TransportAccessor | undefined {
    if (!this._transport) return undefined;
    const transportRef = this._transport;
    return {
      // TODO: Consider deriving supportsElicit from transport capabilities
      // instead of hardcoding true when transport is available
      supportsElicit: true,
      elicit: async (message, schema, options) => {
        // Use the JSON-RPC request ID from the transport for proper stream routing
        // The MCP SDK uses this to route elicitation requests through the correct SSE stream
        const relatedRequestId = transportRef.jsonRpcRequestId;
        if (relatedRequestId === undefined) {
          // Fail fast: missing jsonRpcRequestId indicates a programming error or
          // improper context setup. Using a fallback ID can cause routing collisions.
          throw new InvalidInputError(
            'Missing jsonRpcRequestId for elicitation request. ' +
              'Ensure the transport context is properly initialized before calling elicit().',
          );
        }
        const answer = await transportRef.sendElicitRequest(relatedRequestId, message, schema, options);
        return checkedElicitAnswer(answer, schema, options);
      },
    };
  }

  /**
   * Set transport reference (internal use).
   * @internal
   */
  setTransport(transport: TransportRef): void {
    this._transport = transport;
  }

  /**
   * The innermost flow running for this request in the calling async call chain.
   */
  get flow(): FlowBaseRef | undefined {
    return getRunningFlow(this)?.flow ?? this._flow;
  }

  /**
   * Set flow reference (internal use).
   * @internal
   */
  setFlow(flow: FlowBaseRef | undefined): void {
    this._flow = flow;
  }

  /**
   * The scope of the innermost flow running for this request in the calling async call chain.
   */
  get scope(): ScopeRef | undefined {
    return getRunningFlow(this)?.scope ?? this._scope;
  }

  /**
   * Set scope reference (internal use).
   * @internal
   */
  setScope(scope: ScopeRef | undefined): void {
    this._scope = scope;
  }

  // =====================
  // Store Operations
  // =====================

  /**
   * Store context-scoped data.
   *
   * @param key - Storage key
   * @param value - Value to store
   */
  set<T>(key: string | symbol, value: T): void {
    this.store.set(key, value);
  }

  /**
   * Retrieve context-scoped data.
   *
   * @param key - Storage key
   * @returns Stored value or undefined
   */
  get<T>(key: string | symbol): T | undefined {
    return this.store.get(key) as T | undefined;
  }

  /**
   * Check if a key exists in the context store.
   *
   * @param key - Storage key
   * @returns True if key exists
   */
  has(key: string | symbol): boolean {
    return this.store.has(key);
  }

  /**
   * Delete a key from the context store.
   *
   * @param key - Storage key
   * @returns True if key was deleted
   */
  delete(key: string | symbol): boolean {
    return this.store.delete(key);
  }

  // =====================
  // Pre-Resolved Elicit
  // =====================

  /**
   * Set a pre-resolved elicit result for fallback continuation.
   *
   * Used when sendElicitationResult is called to re-invoke the original tool
   * with the user's response already available. The tool's elicit() call will
   * return this result immediately instead of making a new elicit request.
   *
   * @param result - The elicit result from the user
   * @internal
   */
  setPreResolvedElicitResult(result: ElicitResult<unknown>): void {
    this.store.set(PRE_RESOLVED_ELICIT_KEY, result);
  }

  // =====================
  // MRTR (protocol 2026-07-28)
  // =====================

  /**
   * Attach the request's MRTR exchange.
   *
   * Set by the 2026-07-28 dispatcher before running a request. Its presence is
   * what switches `elicit()` from the inline server→client round trip (removed
   * in this revision) to the `InputRequiredResult` round trip.
   *
   * @internal
   */
  setMrtrExchange(exchange: MrtrExchangeRef): void {
    this.store.set(MRTR_EXCHANGE_KEY, exchange);
  }

  /**
   * Get the request's MRTR exchange, if this request is running under
   * protocol 2026-07-28.
   *
   * @internal
   */
  getMrtrExchange(): MrtrExchangeRef | undefined {
    return this.store.get(MRTR_EXCHANGE_KEY) as MrtrExchangeRef | undefined;
  }

  /**
   * Attach the request-scoped notification sink.
   *
   * Set by the 2026-07-28 dispatcher. Its presence routes `notify()` and
   * `progress()` onto THIS request's response stream instead of a session
   * channel, which this revision no longer has.
   *
   * @internal
   */
  setRequestNotificationSink(sink: RequestNotificationSinkRef): void {
    this.store.set(REQUEST_NOTIFICATION_SINK_KEY, sink);
  }

  /**
   * Get the request-scoped notification sink, if this request is running under
   * protocol 2026-07-28.
   *
   * @internal
   */
  getRequestNotificationSink(): RequestNotificationSinkRef | undefined {
    return this.store.get(REQUEST_NOTIFICATION_SINK_KEY) as RequestNotificationSinkRef | undefined;
  }

  /**
   * Get the pre-resolved elicit result, if any.
   *
   * Called by elicit() to check if a result was pre-resolved (fallback continuation).
   *
   * @returns The pre-resolved result, or undefined if not set
   * @internal
   */
  getPreResolvedElicitResult(): ElicitResult<unknown> | undefined {
    return this.store.get(PRE_RESOLVED_ELICIT_KEY) as ElicitResult<unknown> | undefined;
  }

  /**
   * Clear the pre-resolved elicit result.
   *
   * Called after the result has been consumed to prevent it from being used again.
   *
   * @internal
   */
  clearPreResolvedElicitResult(): void {
    this.store.delete(PRE_RESOLVED_ELICIT_KEY);
  }

  // =====================
  // Context Token Operations
  // =====================

  /**
   * Set a token-based provider to be injected into the DI context.
   * Used by auth flows to make providers available to tools via context extensions.
   *
   * @param token - DI token (e.g., ORCHESTRATED_AUTH_ACCESSOR)
   * @param instance - Provider instance to inject
   * @internal
   */
  setContextToken<T>(token: unknown, instance: T): void {
    this._contextTokens.set(token, instance);
  }

  /**
   * Get all context tokens for injection into provider views.
   *
   * @returns Map of token to instance
   * @internal
   */
  getContextTokens(): ReadonlyMap<unknown, unknown> {
    return new Map(this._contextTokens);
  }

  // =====================
  // Later Work
  // =====================

  /**
   * What later work for the same caller takes over: session, auth, trace, headers, bindings, context tokens and client
   * info. What serves this request alone stays behind: its request id, key/value store, transport and credential
   * middleware.
   * @internal
   */
  followUpTemplate(): FollowUpTemplate {
    // A connection's requests carry its transport in the auth info too, where the flows look for it
    const { transport: _transport, ...authInfo } = this._authInfo as Partial<AuthInfo> & { transport?: unknown };
    return {
      args: {
        originId: this.originId,
        sessionId: this.sessionId,
        authInfo,
        scopeId: this.scopeId,
        traceContext: this.traceContext,
        metadata: this.metadata,
        config: this.config,
        platformEnv: this.platformEnv,
        unverifiedRequest: this._unverifiedRequest,
        withoutCredentials: this.withoutCredentials,
      },
      contextTokens: this.getContextTokens(),
      clientInfo: this._clientInfo,
      platformType: this._platformType,
      sessionMetadata: this._sessionMetadata,
      skillsOnly: this.store.has(SKILLS_ONLY_REQUEST),
    };
  }

  /**
   * What work that every caller shares keeps of this request: the platform's bindings, which belong to the deployment,
   * in a context that names nobody. Undefined for a request without bindings: such work has no context then, as at
   * startup.
   * @internal
   */
  forSharedWork(): FrontMcpContext | undefined {
    if (this.bindingsOnly) return this;
    if (this.platformEnv === undefined) return undefined;
    return new FrontMcpContext({
      sessionId: `anon:${randomUUID()}`,
      scopeId: this.scopeId,
      config: this.config,
      platformEnv: this.platformEnv,
      bindingsOnly: true,
    });
  }

  /**
   * A new request made from `template`, with a request id of its own.
   * @internal
   */
  static fromFollowUpTemplate(template: FollowUpTemplate): FrontMcpContext {
    const context = new FrontMcpContext(template.args);
    for (const [token, instance] of template.contextTokens) context.setContextToken(token, instance);
    context._clientInfo = template.clientInfo;
    context._platformType = template.platformType;
    context._sessionMetadata = template.sessionMetadata;
    if (template.skillsOnly) context.set(SKILLS_ONLY_REQUEST, true);
    if (template.args.unverifiedRequest) {
      context._followUpOf = template;
      const { admitted } = template;
      if (admitted && (admitted.expiresAt ?? Infinity) * 1000 > Date.now()) context.recordAuthorization(admitted);
    }
    return context;
  }

  // =====================
  // Timing & Performance
  // =====================

  /**
   * Mark a timing point for performance tracking.
   *
   * @param name - Name of the timing mark
   */
  mark(name: string): void {
    this.marks.set(name, Date.now());
  }

  /**
   * Get elapsed time in milliseconds between two marks.
   *
   * @param from - Start mark name (defaults to 'init')
   * @param to - End mark name (defaults to current time)
   * @returns Elapsed time in milliseconds
   */
  elapsed(from?: string, to?: string): number {
    const fromTime = this.marks.get(from ?? 'init') ?? this.timestamp;
    const toTime = to ? (this.marks.get(to) ?? Date.now()) : Date.now();
    return toTime - fromTime;
  }

  /**
   * Get all timing marks.
   *
   * @returns Read-only map of mark names to timestamps
   */
  getMarks(): ReadonlyMap<string, number> {
    return this.marks;
  }

  // =====================
  // Logging
  // =====================

  /**
   * Get a child logger with context attached.
   *
   * Creates a child logger with a prefix containing the request ID and trace ID
   * for easy request tracing in logs.
   *
   * @param parentLogger - The parent logger to create a child from
   * @returns A logger with requestId and traceId in the prefix
   */
  getLogger(parentLogger: FrontMcpLogger): FrontMcpLogger {
    const prefix = `[${this.requestId.slice(0, 8)}:${this.traceContext.traceId.slice(0, 8)}]`;
    return parentLogger.child(prefix);
  }

  /**
   * Get a summary of the context for logging.
   *
   * Note: sessionId is hashed to prevent accidental exposure of user-identifying
   * session identifiers in logs while still allowing correlation.
   *
   * @returns Object with key context fields
   */
  toLogContext(): Record<string, unknown> {
    return {
      requestId: this.requestId,
      traceId: this.traceContext.traceId,
      parentId: this.traceContext.parentId,
      // Hash sessionId to prevent logging user-identifying information
      sessionIdHash: sha256Hex(this.sessionId).slice(0, 12),
      scopeId: this.scopeId,
      flowName: this.flow?.name,
      elapsed: this.elapsed(),
    };
  }

  // =====================
  // Context-Aware Fetch
  // =====================

  /**
   * Perform a fetch request with automatic header injection.
   *
   * Injects:
   * - Authorization header with the caller's token, only for origins in forwardCallerTokenTo
   * - W3C traceparent header (if autoInjectTracingHeaders is true)
   * - x-request-id header
   * - The request's x-frontmcp-* headers, only for origins in forwardCustomHeadersTo
   *
   * @param input - Request URL or Request object
   * @param init - Request options
   * @param executionSignal - Aborts the request as well, on top of the caller's signal or the request timeout
   * @returns Fetch response
   */
  async fetch(
    input: RequestInfo | URL,
    init?: FrontMcpFetchInit | RequestInit,
    executionSignal?: AbortSignal,
  ): Promise<Response> {
    let effectiveInit: RequestInit = (init ?? {}) as RequestInit;
    let effectiveInput: RequestInfo | URL = input;

    // Apply credential middleware if provider-based credentials requested
    let providerCredentialsUsed = false;
    let send: ((input: RequestInfo | URL, init: RequestInit) => Promise<Response>) | undefined;
    if (init) {
      const creds = (init as FrontMcpFetchInit).credentials;
      if (isFrontMcpCredentials(creds)) {
        providerCredentialsUsed = true;
        if (this._credentialMiddleware) {
          const result = await this._credentialMiddleware.applyCredentials(
            requestUrlOf(input),
            init as FrontMcpFetchInit,
          );
          effectiveInit = result.init;
          if (result.send) send = result.send;
          // Preserve Request method/body when URL changes (e.g., queryApplier)
          if (result.url) {
            if (input instanceof Request) {
              effectiveInput = new Request(result.url, {
                method: input.method,
                headers: input.headers,
                body: input.body,
                signal: input.signal,
              });
            } else {
              effectiveInput = result.url;
            }
          }
        } else {
          // No middleware configured — strip non-standard credentials to prevent passing to native fetch
          const { credentials: _removed, ...rest } = init as FrontMcpFetchInit;
          effectiveInit = rest as RequestInit;
        }
      }
    }

    const inputRequest = effectiveInput instanceof Request ? effectiveInput : undefined;
    const headers = new Headers(effectiveInit.headers ?? inputRequest?.headers);
    const targetOrigin = originOf(requestUrlOf(effectiveInput));

    // The caller's token goes only to allow-listed origins, and never alongside provider credentials.
    const forwardsCallerToken =
      targetOrigin !== undefined &&
      this.config.forwardCallerTokenTo.includes(targetOrigin) &&
      Boolean(this._authInfo.token) &&
      !providerCredentialsUsed &&
      !headers.has('Authorization');
    if (forwardsCallerToken) {
      headers.set('Authorization', `Bearer ${this._authInfo.token}`);
    }

    // Auto-inject tracing headers
    if (this.config.autoInjectTracingHeaders) {
      if (!headers.has('traceparent')) {
        headers.set('traceparent', this.traceContext.raw);
      }
      if (!headers.has('x-request-id')) {
        headers.set('x-request-id', this.requestId);
      }
    }

    const forwardedCustomHeaders =
      targetOrigin !== undefined && this.config.forwardCustomHeadersTo.includes(targetOrigin)
        ? Object.entries(this.metadata.customHeaders).filter(([key]) => !headers.has(key))
        : [];
    for (const [key, value] of forwardedCustomHeaders) {
      headers.set(key, value);
    }
    const forwardsCredentials = providerCredentialsUsed || forwardsCallerToken || forwardedCustomHeaders.length > 0;

    // Use a manual AbortController + setTimeout instead of AbortSignal.timeout()
    // to avoid listener leaks under high concurrency (AbortSignal.timeout() creates
    // fire-and-forget signals whose internal abort listeners are never cleaned up).
    // A Request always carries a signal, so only a signal passed in init replaces the timeout.
    let requestSignal = effectiveInit.signal ?? undefined;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    if (!requestSignal) {
      const controller = new AbortController();
      timeoutId = setTimeout(
        () => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
        this.config.requestTimeout ?? 30000,
      );
      requestSignal = inputRequest ? AbortSignal.any([inputRequest.signal, controller.signal]) : controller.signal;
    }

    const signal = executionSignal ? AbortSignal.any([executionSignal, requestSignal]) : requestSignal;
    const requestedRedirect = effectiveInit.redirect ?? inputRequest?.redirect;

    try {
      const sentInit: RequestInit = {
        ...effectiveInit,
        headers,
        signal,
        // A redirect could carry provider credentials or forwarded caller headers to an origin nobody allow-listed.
        redirect: forwardsCredentials && requestedRedirect !== 'error' ? 'manual' : requestedRedirect,
      };
      const { egress } = this.config;
      if (!egress) {
        this.noteInternalDestination(requestUrlOf(effectiveInput));
        return await (send ?? fetch)(effectiveInput, sentInit);
      }
      const { fetchWithinEgress } = await import('./egress/egress-fetch.js');
      return await fetchWithinEgress(egress, effectiveInput, sentInit, send);
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
  }

  /** Names `fetch.egress`, once for each server, where a request goes to an internal address without it. */
  private noteInternalDestination(url: string): void {
    const { scope } = this;
    if (!scope || notedScopes.has(scope) || !isInternalUrl(url)) return;
    notedScopes.add(scope);
    scope.logger.warn(
      `this.fetch() sends a request to ${originOf(url)}, an internal address. Set fetch: { egress: {} } in @FrontMcp to ` +
        'refuse loopback, private and cloud metadata addresses, and list those that the server needs in egress.allow. ' +
        'With egress: { allowPrivate: true } it reaches all but link-local and metadata addresses, without this line.',
    );
  }
}

const notedScopes = new WeakSet<object>();

/** Whether a URL names a loopback, private or other internal address itself, without a lookup. */
function isInternalUrl(url: string): boolean {
  const hostname = URL.parse(url)?.hostname ?? '';
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true;
  const classified = classifyIpAddress(hostname);
  return classified !== undefined && classified.range !== 'public';
}

function requestUrlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function originOf(url: string): string | undefined {
  try {
    const { origin, protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:' ? origin : undefined;
  } catch {
    return undefined;
  }
}

function toOrigins(entries: string[] | undefined): string[] {
  return (entries ?? []).map(originOf).filter((origin): origin is string => origin !== undefined);
}

/**
 * Alias for FrontMcpContext.
 * Use when you want a shorter name.
 */
export { FrontMcpContext as Context };
