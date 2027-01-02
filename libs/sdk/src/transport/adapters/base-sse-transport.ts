import { type IncomingMessage, type ServerResponse } from 'node:http';

import {
  JSONRPCMessageSchema,
  type AuthInfo,
  type JSONRPCMessage,
  type RequestInfo as McpRequestInfo,
  type MessageExtraInfo,
  type Transport,
} from '@frontmcp/protocol';
import { randomUUID } from '@frontmcp/utils';

import {
  StreamNotReadError,
  TransportAlreadyStartedError,
  TransportNotConnectedError,
  UnsupportedContentTypeError,
} from '../../errors/transport.errors';
import { readBody } from '../../server/adapters/node-http/read-body';
import { isUtf8Json } from '../../server/adapters/utf8-json.body';
import { compileHostValidation, validateHostHeaders } from '../../server/security/host-validation';
import { KEEP_ALIVE_COMMENT } from '../stream-keep-alive';
import { endWhenStalled, PacedWriter, streamLimitsOf, type StreamLimits } from '../stream-limits';

const MAXIMUM_MESSAGE_BYTES = 4 * 1024 * 1024;

function readUtf8Body(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    readBody(req, MAXIMUM_MESSAGE_BYTES, req.headers['content-length'], (error, bytes) =>
      error ? reject(error) : resolve(bytes.toString('utf8')),
    );
  });
}

/**
 * Configuration options for SSEServerTransport.
 */
export interface SSEServerTransportOptions {
  /**
   * List of allowed host header values for DNS rebinding protection.
   * If not specified, host validation is disabled.
   */
  allowedHosts?: string[];

  /**
   * List of allowed origin header values for DNS rebinding protection.
   * If not specified, origin validation is disabled.
   */
  allowedOrigins?: string[];

  /**
   * Enable DNS rebinding protection (requires allowedHosts and/or allowedOrigins to be configured).
   * Default is false for backwards compatibility.
   */
  enableDnsRebindingProtection?: boolean;

  sessionId?: string;

  /** Milliseconds without a write before the stream sends a keep-alive comment (`transport.sse.heartbeatMs`); `0` sends none. */
  heartbeatMs?: number;

  /** What the stream keeps for a client that does not read it (`transport.sse`). @default the defaults of `transport.sse` */
  limits?: StreamLimits;
}

/**
 * Server transport for SSE: this will send messages over an SSE connection and receive messages from HTTP POST requests.
 *
 * This transport is only available in Node.js environments.
 */
export class SSEServerTransport implements Transport {
  private _sseResponse?: ServerResponse;
  private _sessionId: string;
  private _options: SSEServerTransportOptions;
  /** Incrementing event ID counter for SSE events (MCP 2025-11-25 spec compliance) */
  private _eventIdCounter = 0;
  private _heartbeat?: ReturnType<typeof setTimeout>;
  private readonly _limits: StreamLimits;
  private readonly _writer: PacedWriter;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage, extra?: MessageExtraInfo) => void;

  /**
   * Creates a new SSE server transport, which will direct the client to POST messages to the relative or absolute URL identified by `_endpoint`.
   */
  constructor(
    private _endpoint: string,
    private res: ServerResponse,
    options?: SSEServerTransportOptions,
  ) {
    this._sessionId = options?.sessionId ?? randomUUID();
    this._options = options || { enableDnsRebindingProtection: false };
    this._limits = options?.limits ?? streamLimitsOf(undefined);
    // The client does not read: what waits for it goes with the connection, whose close ends the session
    this._writer = new PacedWriter(res, this._limits, () => res.destroy());
  }

  /**
   * Validates request headers for DNS rebinding protection.
   *
   * Since v1.7.2 the primary defence is the adapter-level Host validation, which
   * runs before routing and therefore already covers `/sse` and `/message`
   * (GHSA-mc9g-v2cp-vfff). These per-transport options remain for a host that
   * constructs the transport directly; they delegate to the same rules so the
   * two can never disagree about what a valid Host looks like.
   *
   * @returns Error message if validation fails, undefined if validation passes.
   */
  private validateRequestHeaders(req: IncomingMessage): string | undefined {
    // Skip validation if protection is not enabled
    if (!this._options.enableDnsRebindingProtection) {
      return undefined;
    }

    const rejection = validateHostHeaders(
      {
        host: req.headers.host,
        forwardedHost: req.headers['x-forwarded-host'] as string | undefined,
        origin: req.headers.origin,
      },
      compileHostValidation({
        allowedHosts: this._options.allowedHosts?.length ? this._options.allowedHosts : undefined,
        allowedOrigins: this._options.allowedOrigins?.length ? this._options.allowedOrigins : undefined,
      }),
    );

    return rejection?.message;
  }

  /**
   * Handles the initial SSE connection request.
   *
   * This should be called when a GET request is made to establish the SSE stream.
   */
  async start(): Promise<void> {
    if (this._sseResponse) {
      throw new TransportAlreadyStartedError(
        'SSEServerTransport already started! If using Server class, note that connect() calls start() automatically.',
      );
    }

    this.res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });

    // Send the endpoint event
    // Use a dummy base URL because this._endpoint is relative.
    // This allows using URL/URLSearchParams for robust parameter handling.
    const dummyBase = 'http://localhost'; // Any valid base works
    const endpointUrl = new URL(this._endpoint, dummyBase);
    endpointUrl.searchParams.set('sessionId', this._sessionId);

    // Reconstruct the relative URL string (pathname + search + hash)
    const relativeUrlWithSession = endpointUrl.pathname + endpointUrl.search + endpointUrl.hash;

    // Include event ID per MCP 2025-11-25 spec for client reconnection support
    const eventId = ++this._eventIdCounter;
    this.res.write(`id: ${eventId}\nevent: endpoint\ndata: ${relativeUrlWithSession}\n\n`);

    this._sseResponse = this.res;
    this.res.on('close', () => {
      clearTimeout(this._heartbeat);
      this._writer.clear();
      this._sseResponse = undefined;
      this.onclose?.();
    });
    endWhenStalled(this.res, this._limits);
    this.armHeartbeat(this._options.heartbeatMs ?? 0);
  }

  private armHeartbeat(heartbeatMs: number): void {
    if (heartbeatMs <= 0) return;
    this._heartbeat = setTimeout(() => {
      if (!this._sseResponse || this._sseResponse.writableEnded) return;
      // What waits for the client keeps the connection busy already
      if (!this._writer.isWaiting && !this._sseResponse.writableLength) this._sseResponse.write(KEEP_ALIVE_COMMENT);
      this._heartbeat?.refresh();
    }, heartbeatMs);
    this._heartbeat.unref?.();
  }

  /**
   * Handles incoming POST messages.
   *
   * This should be called when a POST request is made to send a message to the server.
   */
  async handlePostMessage(
    req: IncomingMessage & { auth?: AuthInfo },
    res: ServerResponse,
    parsedBody?: unknown,
  ): Promise<void> {
    if (!this._sseResponse) {
      const message = 'SSE connection not established';
      res.writeHead(500).end(message);
      throw new TransportNotConnectedError(message);
    }

    // Validate request headers for DNS rebinding protection
    const validationError = this.validateRequestHeaders(req);
    if (validationError) {
      res.writeHead(403).end(validationError);
      this.onerror?.(new Error(validationError));
      return;
    }

    const authInfo: AuthInfo | undefined = req.auth;
    const requestInfo: McpRequestInfo = {
      headers: req.headers as Record<string, string | string[] | undefined>,
    };

    let body: string | unknown;
    try {
      if (!isUtf8Json(req)) {
        throw new UnsupportedContentTypeError(req.headers['content-type'] ?? '');
      }

      body = parsedBody ?? (await readUtf8Body(req));
    } catch (error) {
      res.writeHead(400).end(String(error));
      this.onerror?.(error as Error);
      return;
    }

    try {
      await this.handleMessage(typeof body === 'string' ? JSON.parse(body) : body, { requestInfo, authInfo });
    } catch {
      res.writeHead(400).end(`Invalid message: ${body}`);
      return;
    }

    res.writeHead(202).end('Accepted');
  }

  /**
   * Handle a client message, regardless of how it arrived. This can be used to inform the server of messages that arrive via a means different than HTTP POST.
   */
  async handleMessage(message: unknown, extra?: MessageExtraInfo): Promise<void> {
    let parsedMessage: JSONRPCMessage;
    try {
      parsedMessage = JSONRPCMessageSchema.parse(message);
    } catch (error) {
      this.onerror?.(error as Error);
      throw error;
    }

    this.onmessage?.(parsedMessage, extra);
  }

  async close(): Promise<void> {
    clearTimeout(this._heartbeat);
    if (this._sseResponse) this._writer.end();
    this._sseResponse = undefined;
    this.onclose?.();
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (!this._sseResponse) {
      throw new TransportNotConnectedError();
    }

    // Include event ID per MCP 2025-11-25 spec for client reconnection support
    const eventId = ++this._eventIdCounter;
    const event = `id: ${eventId}\nevent: message\ndata: ${JSON.stringify(message)}\n\n`;
    if (!this._writer.write(event)) {
      this._sseResponse.destroy();
      throw new StreamNotReadError();
    }
    this._heartbeat?.refresh();
  }

  /** Whether the client is so far behind that a request should be refused rather than its answer added. */
  get isReaderBehind(): boolean {
    return this._writer.isBehind;
  }

  /**
   * Returns the session ID for this transport.
   *
   * This can be used to route incoming POST requests.
   */
  get sessionId(): string {
    return this._sessionId;
  }

  /**
   * Returns the current event ID counter value.
   *
   * This is the ID that was used for the last sent event.
   * Useful for testing and debugging reconnection scenarios.
   */
  get lastEventId(): number {
    return this._eventIdCounter;
  }

  /**
   * Protected setter for the event ID counter, exposed so subclasses can
   * restore counter state when recreating a session from persisted
   * checkpoints (see RecreateableSSEServerTransport). Callers MUST validate
   * the input is a non-negative integer before calling.
   */
  protected setEventIdCounter(eventId: number): void {
    this._eventIdCounter = eventId;
  }
}
