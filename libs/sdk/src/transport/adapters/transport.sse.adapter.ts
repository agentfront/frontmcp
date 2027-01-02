import { type ZodType } from '@frontmcp/lazy-zod';
import { type RequestId } from '@frontmcp/protocol';
import { randomUUID } from '@frontmcp/utils';

import { type ServerResponse } from '../../common';
import { DEFAULT_ELICIT_TTL, type ElicitOptions, type ElicitResult } from '../../elicitation/elicitation.types';
import { InternalMcpError, InvalidInputError } from '../../errors';
import { StreamNotReadError } from '../../errors/transport.errors';
import { sessionIdHash } from '../../logger/session-id-hash';
import { type AuthenticatedServerRequest } from '../../server/server.types';
import { mcpRefusal, requestIdOf } from '../mcp-refusal';
import { streamHeartbeatMs } from '../stream-keep-alive';
import { streamLimitsOf } from '../stream-limits';
import { rpcRequest } from '../transport.error';
import type { RecreateableSSEServerTransport } from './sse-transport';
import { LocalTransportAdapter } from './transport.local.adapter';

let RecreateableTransport: typeof RecreateableSSEServerTransport | undefined;

// The SSE transport reads POST bodies with raw-body and content-type, which a stdio server never needs.
export async function loadSseTransport(): Promise<void> {
  RecreateableTransport ??= (await import('./sse-transport.js')).RecreateableSSEServerTransport;
}

function sseTransportClass(): typeof RecreateableSSEServerTransport {
  if (!RecreateableTransport) {
    throw new InternalMcpError('The SSE transport was used before loadSseTransport() loaded it');
  }
  return RecreateableTransport;
}

/** Whether a POST body is a JSON-RPC request, or a batch that holds one: a message with a method and an id. */
function isRequestBody(body: unknown): boolean {
  const messages: unknown[] = Array.isArray(body) ? body : [body];
  return messages.some((message) => {
    const { method, id } = (message ?? {}) as { method?: unknown; id?: unknown };
    return method !== undefined && id !== undefined;
  });
}

export class TransportSSEAdapter extends LocalTransportAdapter<RecreateableSSEServerTransport> {
  private ended = false;

  /** A destroy without a reason ends the session: closing the transport ends its stream and aborts its in-flight calls. */
  override async destroy(reason?: string): Promise<void> {
    if (reason === undefined) {
      // Closing the transport calls its onclose, which is this destroy again
      if (this.ended) return;
      this.ended = true;
      await this.transport.close().catch(() => undefined);
    }
    return super.destroy(reason);
  }

  /** A session has its stream open until it ends. */
  override get hasOpenStreams(): boolean {
    return !this.ended;
  }

  /**
   * Configures common error and close handlers for SSE transports.
   */
  private configureTransportHandlers(transport: RecreateableSSEServerTransport): void {
    transport.onerror = (error) => {
      // Use safe logging to avoid Node.js 24 util.inspect bug with Zod errors
      console.error('SSE error:', error instanceof Error ? error.message : 'Unknown error');
    };
    transport.onclose = this.destroy.bind(this);
  }

  override createTransport(sessionId: string, res: ServerResponse): RecreateableSSEServerTransport {
    this.logger.info(`new transport session: ${sessionIdHash(sessionId)}`);
    const SseTransport = sseTransportClass();
    const transport = new SseTransport(`${this.scope.fullPath}/message`, res, {
      sessionId: sessionId,
      heartbeatMs: streamHeartbeatMs(this.scope.metadata.transport),
      limits: streamLimitsOf(this.scope.metadata.transport),
    });
    this.configureTransportHandlers(transport);
    return transport;
  }

  /**
   * Recreates a transport with preserved session state.
   * Use this when restoring a session from Redis or other storage.
   *
   * @param sessionId - The session ID to restore
   * @param res - The new response stream for SSE
   * @param lastEventId - The last event ID that was sent (for reconnection support)
   */
  createTransportFromSession(
    sessionId: string,
    res: ServerResponse,
    lastEventId?: number,
  ): RecreateableSSEServerTransport {
    this.logger.info(
      `recreating transport session: ${sessionIdHash(sessionId)}, lastEventId: ${lastEventId ?? 'none'}`,
    );
    const SseTransport = sseTransportClass();
    const transport = new SseTransport(`${this.scope.fullPath}/message`, res, {
      sessionId: sessionId,
      initialEventId: lastEventId,
      heartbeatMs: streamHeartbeatMs(this.scope.metadata.transport),
      limits: streamLimitsOf(this.scope.metadata.transport),
    });
    this.configureTransportHandlers(transport);
    return transport;
  }

  initialize(req: AuthenticatedServerRequest, res: ServerResponse): Promise<void> {
    this.logger.verbose(`[${sessionIdHash(this.key.sessionId)}] handle initialize request`);
    this.ensureAuthInfo(req, this);
    return Promise.resolve();
  }

  async handleRequest(req: AuthenticatedServerRequest, res: ServerResponse): Promise<void> {
    // Wait for server connection to complete before handling request
    await this.ready;

    const authInfo = this.ensureAuthInfo(req, this);

    if (this.handleIfElicitResult(req)) {
      this.logger.verbose(`[${sessionIdHash(this.key.sessionId)}] handled elicitation result`);
      // Send HTTP 202 Accepted response for elicitation results
      // The elicitation result is processed asynchronously, so we acknowledge receipt
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, result: {} }));
      return;
    }
    // The answer of a request goes on the stream; a notification, or an answer of the client, adds nothing to it
    if (isRequestBody(req.body) && this.transport.isReaderBehind) {
      this.logger.warn(`[${sessionIdHash(this.key.sessionId)}] request refused: the client does not read its stream`);
      const headers = { 'Retry-After': '1' };
      const refusal = mcpRefusal(new StreamNotReadError(), { id: requestIdOf(req.body), headers });
      res.writeHead(refusal.status, { 'Content-Type': refusal.contentType, ...refusal.headers });
      res.end(JSON.stringify(refusal.body));
      return;
    }
    if (req.method === 'GET') {
      this.logger.verbose(`[${sessionIdHash(this.key.sessionId)}] handle get request`);
      return this.transport.handleMessage(req.body, {
        requestInfo: {
          headers: req.headers as Record<string, string | string[] | undefined>,
        },
        authInfo,
      });
    } else {
      this.logger.verbose(`[${sessionIdHash(this.key.sessionId)}] handle post request`);
      return this.transport.handlePostMessage(req, res, req.body);
    }
  }

  /**
   * Send an elicitation request to the client.
   *
   * Only one elicit per session is allowed. A new elicit will cancel any pending one.
   * On timeout, an ElicitationTimeoutError is thrown to kill tool execution.
   *
   * In distributed mode, the pending elicitation is stored in Redis and results
   * are routed via pub/sub, allowing the response to be received by any node.
   */
  async sendElicitRequest<S extends ZodType>(
    relatedRequestId: RequestId,
    message: string,
    requestedSchema: S,
    options?: ElicitOptions,
  ): Promise<ElicitResult<S extends ZodType<infer O> ? O : unknown>> {
    const { mode = 'form', ttl = DEFAULT_ELICIT_TTL, elicitationId, url } = options ?? {};

    // URL mode requires the url the client opens; its elicitationId is generated when not given
    if (mode === 'url' && !url) {
      throw new InvalidInputError('url is required when mode is "url"');
    }

    // Cancel any previous pending elicit (only one per session)
    await this.cancelPendingElicit();

    // Generate elicit ID if not provided or empty
    const elicitId = elicitationId || `elicit-${this.newRequestId}`;
    const requestId = this.newRequestId;
    const questionId = randomUUID();
    const sessionId = this.key.sessionId;
    const expiresAt = Date.now() + ttl;

    // Store pending elicitation in the store (for distributed mode)
    const store = this.requireElicitStore();
    await store.setPending({
      elicitId,
      sessionId,
      createdAt: Date.now(),
      expiresAt,
      message,
      mode,
      requestId,
      questionId,
    });

    // Build request params based on mode
    const params: Record<string, unknown> = {
      mode,
      message,
      requestedSchema: (await import('../../schema/entry-schema.js')).elicitRequestedSchemaOf(
        requestedSchema as ZodType,
      ),
    };

    // URL mode names the page to open and the id that correlates its completion
    if (mode === 'url') {
      params['elicitationId'] = elicitId;
      params['url'] = url;
    }

    this.logger.info('sendElicitRequest', { relatedRequestId, elicitId, mode, ttl });

    // Send the elicitation/create request
    await this.transport.send(rpcRequest(requestId, 'elicitation/create', params));

    return this.awaitElicitAnswer(store, { elicitId, questionId, requestId, relatedRequestId, ttl });
  }
}
