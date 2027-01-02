/**
 * Custom StreamableHTTPServerTransport that supports session recreation.
 *
 * The MCP SDK's transport sets `_initialized` and `sessionId` only during
 * the initialize request handshake. When recreating a transport from Redis
 * (e.g., in serverless environments), we need to set these values directly.
 *
 * This class extends the MCP SDK's transport to expose a public API for
 * session recreation, avoiding the need to access private properties.
 */
import { type ServerResponse } from 'node:http';

import {
  StreamableHTTPServerTransport,
  type JSONRPCMessage,
  type RequestId,
  type TransportSendOptions,
} from '@frontmcp/protocol';

import { InvalidTransportSessionError } from '../../errors/transport.errors';
import { isRequestId } from '../mcp-20260728/request-validation';
import { endWhenStalled, streamLimitsOf, withinStreamLimits, type StreamLimits } from '../stream-limits';

export interface StreamableHTTPServerTransportOptions {
  /**
   * A function that generates a session ID for the transport.
   * If provided, sessions are stateful and require the mcp-session-id header.
   * If undefined, the transport operates in stateless mode.
   */
  sessionIdGenerator?: () => string;

  /**
   * If true, responses are sent as JSON instead of SSE.
   * Default: false (SSE streaming mode)
   */
  enableJsonResponse?: boolean;

  /**
   * Event store for resumability support.
   * Type uses `any` because the EventStore interface is not exported from the MCP SDK
   * and varies between SDK versions. The actual type is defined internally by
   * StreamableHTTPServerTransport.
   */

  eventStore?: any;

  /** Milliseconds between the keep-alive comments of an open SSE stream (`transport.sse.heartbeatMs`); `0` sends none. */
  keepAliveMs?: number;

  /** What a stream keeps for a client that does not read it (`transport.sse`). @default the defaults of `transport.sse` */
  limits?: StreamLimits;

  /**
   * Callback when a session is initialized.
   */
  onsessioninitialized?: (sessionId: string) => void | Promise<void>;

  /**
   * Callback when a session is closed.
   */
  onsessionclosed?: (sessionId?: string) => void | Promise<void>;

  /** @deprecated Ignored: a stateless transport (no `sessionIdGenerator`) serves one request. */
  isStateless?: boolean;
}

/**
 * StreamableHTTPServerTransport with session recreation support.
 *
 * This is a drop-in replacement for the MCP SDK's StreamableHTTPServerTransport
 * that adds the ability to recreate a session without replaying the initialization
 * handshake. This is essential for serverless environments where the transport
 * may be evicted from memory and needs to be recreated from a stored session.
 *
 * It extends StreamableHTTPServerTransport to maintain full compatibility while
 * adding public methods to set initialization state.
 */
export class RecreateableStreamableHTTPServerTransport extends StreamableHTTPServerTransport {
  /**
   * Stores pending initialization state when setInitializationState is called
   * before _webStandardTransport is ready. Applied on first handleRequest.
   */
  private _pendingInitState?: string;

  private readonly _limits: StreamLimits;

  /** The id of an `initialize` until it is answered, and whether the latest one was answered with an error. */
  private _initializeId?: RequestId;
  private _isInitializeRefused = false;

  constructor(options: StreamableHTTPServerTransportOptions = {}) {
    super(options);
    this._limits = options.limits ?? streamLimitsOf(undefined);
  }

  /** An SSE stream ends, with its connection, once more waits for its client than it may keep, or for too long. */
  protected override streamBody(body: ReadableStream<Uint8Array>, res: ServerResponse): ReadableStream<Uint8Array> {
    endWhenStalled(res, this._limits);
    return withinStreamLimits(body, this._limits, () => res.destroy());
  }

  /**
   * Returns whether the transport has been initialized.
   */
  get isInitialized(): boolean {
    // Access internal MCP SDK property - may change between SDK versions.
    // Uses optional chaining with fallback for safety.

    return (this as any)._webStandardTransport?._initialized ?? false;
  }

  /** Whether the latest `initialize` was answered with an error: the session it was to open has no client. */
  get isInitializeRefused(): boolean {
    return this._isInitializeRefused;
  }

  override send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    const isAnswer = 'result' in message || 'error' in message;
    if (isAnswer && message.id !== undefined && message.id === this._initializeId) {
      this._isInitializeRefused = 'error' in message;
      this._initializeId = undefined;
    }
    return super.send(message, options);
  }

  /** How many responses and `GET` streams of the session are open. */
  get openStreamCount(): number {
    return (this as any)._webStandardTransport?._streamMapping?.size ?? 0;
  }

  /**
   * Returns whether there's a pending initialization state waiting to be applied.
   * This is true when setInitializationState was called before _webStandardTransport existed.
   */
  get hasPendingInitState(): boolean {
    return this._pendingInitState !== undefined;
  }

  /**
   * Sets the transport to an initialized state with the given session ID.
   * Use this when recreating a transport from a stored session.
   *
   * This method allows you to "restore" a session without replaying the
   * initialization handshake. After calling this method, the transport
   * will accept requests with the given session ID.
   *
   * If the internal transport is not ready yet (common in serverless cold starts),
   * the state is stored and applied on the first handleRequest call.
   *
   * @param sessionId - The session ID that was previously assigned to this session
   * @throws Error if sessionId is empty or invalid
   */
  setInitializationState(sessionId: string): void {
    // Validate sessionId
    if (!sessionId || typeof sessionId !== 'string' || sessionId.trim() === '') {
      throw new InvalidTransportSessionError('[RecreateableStreamableHTTPServerTransport] sessionId cannot be empty');
    }

    // Access the internal WebStandardTransport
    // Note: This accesses MCP SDK internals which may change between versions

    const webTransport = (this as any)._webStandardTransport;
    if (!webTransport) {
      // Transport not ready yet - store for deferred application
      // This happens during serverless cold starts when recreation occurs
      // before the first request is processed
      this._pendingInitState = sessionId;
      return;
    }

    this._applyInitState(webTransport, sessionId);
  }

  /**
   * Resets the transport's initialization state to allow re-initialization.
   *
   * This is needed when a client reconnects after terminating its session:
   * the cached transport is still marked as initialized, but the client
   * needs to re-initialize. Resetting _initialized and sessionId allows
   * the MCP SDK to process a fresh initialize request.
   *
   * This is the inverse of setInitializationState().
   */
  resetForReinitialization(): void {
    const webTransport = (this as any)._webStandardTransport;
    if (!webTransport) {
      this._pendingInitState = undefined;
      return;
    }

    if (!('_initialized' in webTransport)) {
      throw new InvalidTransportSessionError(
        '[RecreateableStreamableHTTPServerTransport] Expected _initialized field not found on internal transport. ' +
          'This may indicate an incompatible MCP SDK version.',
      );
    }

    webTransport._initialized = false;
    webTransport.sessionId = undefined;
    this._pendingInitState = undefined;
  }

  /**
   * Applies initialization state to the internal transport.
   * @param webTransport - The internal _webStandardTransport object
   * @param sessionId - The session ID to set
   * @throws Error if the MCP SDK version is incompatible
   */

  private _applyInitState(webTransport: any, sessionId: string): void {
    // Verify _initialized field exists (SDK version safety check)
    // Note: sessionId is only assigned during initialization request processing,
    // so it won't exist on a fresh transport - we're about to set it.
    if (!('_initialized' in webTransport)) {
      throw new InvalidTransportSessionError(
        '[RecreateableStreamableHTTPServerTransport] Expected _initialized field not found on internal transport. ' +
          'This may indicate an incompatible MCP SDK version.',
      );
    }

    webTransport._initialized = true;
    webTransport.sessionId = sessionId;
  }

  /** Override handleRequest to apply any pending initialization state before processing. */
  override async handleRequest(req: any, res: any, body?: any): Promise<void> {
    const initializeId = body?.method === 'initialize' && isRequestId(body.id) ? body.id : undefined;
    if (body?.method === 'initialize') {
      this._initializeId = initializeId;
      this._isInitializeRefused = false;
    }
    // Apply deferred initialization state before processing request
    if (this._pendingInitState) {
      const webTransport = (this as any)._webStandardTransport;
      if (webTransport) {
        this._applyInitState(webTransport, this._pendingInitState);
        this._pendingInitState = undefined;
      }
    }
    // The MCP transport types every body it writes. The host's default `application/json` would
    // otherwise stay on its bodyless `202 Accepted`, which @hono/node-server 2 no longer replaces.
    if (!res.headersSent) res.removeHeader?.('Content-Type');
    try {
      await super.handleRequest(req, res, body);
    } finally {
      // Refused before the server saw it, so no answer has this id
      if (this._initializeId === initializeId) this._initializeId = undefined;
    }
  }
}
