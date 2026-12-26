import { type ZodType } from '@frontmcp/lazy-zod';
import { type RequestId } from '@frontmcp/protocol';

import { type ServerResponse } from '../../common';
import { type ElicitOptions, type ElicitResult } from '../../elicitation';
import { ElicitationTimeoutError, InternalMcpError } from '../../errors';
import { sessionIdHash } from '../../logger/session-id-hash';
import { onConnection, requestConnectionOf } from '../../notification/request-connection';
import { type AuthenticatedServerRequest } from '../../server/server.types';
import { createSessionScopedEventStore } from '../event-stores/session-scoped.event-store';
import { streamHeartbeatMs } from '../stream-keep-alive';
import { rpcRequest } from '../transport.error';
import { type TransportType } from '../transport.types';
import type { RecreateableStreamableHTTPServerTransport } from './streamable-http-transport';
import { LocalTransportAdapter } from './transport.local.adapter';

let RecreateableTransport: typeof RecreateableStreamableHTTPServerTransport | undefined;

// Its base class, the MCP SDK's Node HTTP transport, loads @hono/node-server and undici, which a stdio server never needs.
export async function loadStreamableHttpTransport(): Promise<void> {
  RecreateableTransport ??= (await import('./streamable-http-transport.js')).RecreateableStreamableHTTPServerTransport;
}

/** The session ID generator of a transport: none for a stateless one, which serves one request in the SDK's stateless mode. */
export const resolveSessionIdGenerator = (
  transportType: TransportType,
  sessionId: string,
): (() => string) | undefined => {
  return transportType === 'stateless-http' ? undefined : () => sessionId;
};

export class TransportStreamableHttpAdapter extends LocalTransportAdapter<RecreateableStreamableHTTPServerTransport> {
  /** The `ui/callServerTool` calls in flight, which the MCP server does not track, with their request ids. */
  private readonly widgetCalls = new Map<AbortController, RequestId>();

  override createTransport(sessionId: string, response: ServerResponse): RecreateableStreamableHTTPServerTransport {
    const sessionIdGenerator = resolveSessionIdGenerator(this.key.type, sessionId);

    // Get EventStore from scope configuration (undefined if not enabled)
    // By default, EventStore is disabled because Claude.ai's client doesn't handle priming events correctly.
    // Enable via transport.eventStore config if your clients support SSE resumability.
    //
    // The scope's store is SHARED by every session, and the upstream replay
    // contract passes no caller identity — so a client could present another
    // session's `Last-Event-ID` and be handed that session's backlog
    // (GHSA-84j6-jc92-77jm). Scope it to this session, which is known right here.
    // A transport that serves one request has no stream to resume
    const sharedEventStore = this.key.type === 'stateless-http' ? undefined : this.scope.eventStore;
    const eventStore = sharedEventStore ? createSessionScopedEventStore(sharedEventStore, sessionId) : undefined;

    if (!RecreateableTransport) {
      throw new InternalMcpError(
        'The Streamable HTTP transport was used before loadStreamableHttpTransport() loaded it',
      );
    }
    return new RecreateableTransport({
      sessionIdGenerator,
      onsessionclosed: () => {
        // Note: We don't call this.destroy() here because the adapter
        // lifecycle is managed by the transport registry, not session events.
      },
      onsessioninitialized: (sessionId) => {
        if (sessionId) {
          this.logger.verbose('[StreamableHttpAdapter] session initialized', {
            sessionIdHash: sessionIdHash(sessionId),
          });
        } else {
          this.logger.verbose('[StreamableHttpAdapter] stateless session initialized');
        }
      },
      // Pass EventStore from scope config (or undefined to disable resumability)
      // When undefined: disabled to prevent priming events - Claude.ai's client doesn't handle them
      // The priming event has empty data with no `event:` type, which violates MCP spec
      // ("Event types MUST be message") and confuses some clients
      eventStore,
      keepAliveMs: streamHeartbeatMs(this.scope.metadata.transport),
    });
  }

  async initialize(req: AuthenticatedServerRequest, res: ServerResponse): Promise<void> {
    this.ensureAuthInfo(req, this);

    this.logger.verbose('[StreamableHttpAdapter] initialize() called', {
      method: req.method,
      sessionIdHash: sessionIdHash(this.key.sessionId),
      bodyMethod: (req.body as { method?: string })?.method,
      bodyJsonrpc: (req.body as { jsonrpc?: string })?.jsonrpc,
      bodyId: (req.body as { id?: number })?.id,
      bodyType: typeof req.body,
      bodyKeys: req.body && typeof req.body === 'object' ? Object.keys(req.body) : [],
    });

    // Wait for server connection to complete before handling request
    await this.ready;

    // Debug: log transport state
    this.logger.verbose('[StreamableHttpAdapter] transport state before handleRequest', {
      isRecreatable: RecreateableTransport !== undefined && this.transport instanceof RecreateableTransport,

      hasWebTransport: !!(this.transport as any)._webStandardTransport,

      webTransportInitialized: (this.transport as any)._webStandardTransport?._initialized,

      webTransportStarted: (this.transport as any)._webStandardTransport?._started,

      hasSessionIdGenerator: (this.transport as any)._webStandardTransport?.sessionIdGenerator !== undefined,
    });

    // Intercept response to log what gets sent back to client
    const originalWrite = res.write.bind(res) as typeof res.write;
    const originalEnd = res.end.bind(res) as typeof res.end;
    let responseBody = '';

    res.write = function (this: ServerResponse, chunk: any, encodingOrCb?: any, cb?: any): boolean {
      if (chunk) {
        responseBody += typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk);
      }
      return originalWrite.call(this, chunk, encodingOrCb, cb);
    } as typeof res.write;

    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const adapter = this;

    res.end = function (this: ServerResponse, chunk?: any, encodingOrCb?: any, cb?: any): ServerResponse {
      if (chunk) {
        responseBody += typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk);
      }
      adapter.logger.verbose('[StreamableHttpAdapter] initialize response', {
        statusCode: res.statusCode,
        headers: res.getHeaders?.() ?? {},
        bodyLength: responseBody.length,
      });
      return originalEnd.call(this, chunk, encodingOrCb, cb);
    } as typeof res.end;

    return this.transport.handleRequest(req, res, req.body);
  }

  async handleRequest(req: AuthenticatedServerRequest, res: ServerResponse): Promise<void> {
    this.ensureAuthInfo(req, this);
    //
    // if ((await this.isInitialized) && isInitializeRequest(req.body)) {
    //   await this.transport.close();
    //   this.isInitialized = this.connectStreamableTransport(req.authSession.session!.id);
    //   await this.ready;
    // }

    if (req.method === 'GET') {
      return this.transport.handleRequest(req, res);
    } else {
      // Check for elicitation result and handle it
      // Note: The HTTP response is handled by the caller (onElicitResult flow stage)
      if (this.handleIfElicitResult(req)) {
        return;
      }
      this.cancelWidgetCalls(req.body);
      return this.transport.handleRequest(req, res, req.body);
    }
  }

  /**
   * Run a widget's `ui/callServerTool` call: its signal aborts as the one of a `tools/call` with this request id does.
   * The `transport` for its auth info only says which connection it came on, as a widget's call asks no question.
   */
  async runWidgetCall<T>(
    requestId: RequestId,
    call: (signal: AbortSignal, transport?: object) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const connection = requestConnectionOf({ transport: this });
    this.widgetCalls.set(controller, requestId);
    try {
      return await call(controller.signal, connection && onConnection({}, connection));
    } finally {
      this.widgetCalls.delete(controller);
    }
  }

  /** Abort the widget calls that the `notifications/cancelled` of a request's body name. */
  private cancelWidgetCalls(body: unknown): void {
    if (this.widgetCalls.size === 0) return;
    for (const message of [body].flat() as Array<{ method?: unknown; params?: Record<string, unknown> } | null>) {
      if (message?.method !== 'notifications/cancelled') continue;
      for (const [controller, requestId] of this.widgetCalls) {
        if (requestId === message.params?.['requestId']) controller.abort(message.params['reason']);
      }
    }
  }

  /** A destroy without a reason is the client's DELETE: closing the transport aborts the session's in-flight calls. */
  override async destroy(reason?: string): Promise<void> {
    if (reason === undefined) {
      for (const controller of this.widgetCalls.keys()) controller.abort();
      await this.transport.close().catch(() => undefined);
    }
    return super.destroy(reason);
  }

  /**
   * Send an elicitation request to the client.
   *
   * Only one elicit per session is allowed. A new elicit will cancel any pending one.
   * On timeout, an ElicitationTimeoutError is thrown to kill tool execution.
   *
   * Uses the ElicitationRequestFlow for preparation (validation, ID generation,
   * storing pending record, building params) with hook support for middleware.
   *
   * In distributed mode, the pending elicitation is stored in Redis and results
   * are routed via pub/sub, allowing the response to be received by any node.
   *
   * @param relatedRequestId - The request ID that triggered this elicit
   * @param message - Message to display to the user
   * @param requestedSchema - Zod schema for the expected response
   * @param options - Elicit options (mode, ttl, elicitationId)
   * @returns ElicitResult with status and typed content
   */
  async sendElicitRequest<S extends ZodType>(
    relatedRequestId: RequestId,
    message: string,
    requestedSchema: S,
    options?: ElicitOptions,
  ): Promise<ElicitResult<S extends ZodType<infer O> ? O : unknown>> {
    // Cancel any previous pending elicit (only one per session)
    await this.cancelPendingElicit();

    const store = this.requireElicitStore();
    const sessionId = this.key.sessionId;
    const requestId = this.newRequestId;

    // Run ElicitationRequestFlow for preparation (with hook support)
    // Flow handles: input validation, elicit ID generation, storing pending record, building params
    const flowOutput = await this.scope.runFlowForOutput('elicitation:request', {
      relatedRequestId,
      requestId,
      sessionId,
      message,
      requestedSchema: (await import('../../schema/entry-schema.js')).elicitRequestedSchemaOf(
        requestedSchema as ZodType,
      ),
      options,
    });

    const { elicitId, expiresAt, requestParams, pendingRecord } = flowOutput;
    const ttl = expiresAt - Date.now();

    // Send the elicitation/create request
    this.logger.verbose('[StreamableHttpAdapter] sendElicitRequest: sending elicitation/create', {
      relatedRequestId,
      elicitId,
      mode: pendingRecord.mode,
      // The message can carry a secret the user alone must see (a connect link's confirmation code): its size only
      messageLength: message.length,
    });
    try {
      await this.transport.send(rpcRequest(requestId, 'elicitation/create', requestParams), {
        relatedRequestId,
      });
      this.logger.verbose('[StreamableHttpAdapter] sendElicitRequest: transport.send() completed');
    } catch (error) {
      this.logger.error('[StreamableHttpAdapter] sendElicitRequest: transport.send() failed', error);
      // Clean up pending record to avoid stale state
      try {
        await store.deletePending(sessionId);
        this.logger.verbose('[StreamableHttpAdapter] sendElicitRequest: cleaned up pending record after send failure');
      } catch (cleanupError) {
        this.logger.warn('[StreamableHttpAdapter] sendElicitRequest: failed to clean up pending record', cleanupError);
      }
      throw error;
    }

    // Create promise with timeout and store subscription
    // Uses settlement guard to prevent double resolution from concurrent paths
    return new Promise<ElicitResult<S extends ZodType<infer O> ? O : unknown>>((resolve, reject) => {
      let settled = false;
      let unsubscribe: (() => Promise<void>) | undefined;

      const cleanup = () => {
        clearTimeout(timeoutHandle);
        this.pendingElicit = undefined;
        void unsubscribe?.();
      };

      const safeResolve = (result: ElicitResult<unknown>) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result as ElicitResult<S extends ZodType<infer O> ? O : unknown>);
      };

      const safeReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      // Set timeout to throw ElicitationTimeoutError (kills execution)
      const timeoutHandle = setTimeout(async () => {
        if (settled) return;
        settled = true;
        this.pendingElicit = undefined;
        await unsubscribe?.();
        await store.deletePending(sessionId);
        reject(new ElicitationTimeoutError(elicitId, ttl));
      }, ttl);

      // Subscribe to results via the store (for distributed mode)
      // Pass sessionId for encrypted stores to enable decryption
      store
        .subscribeResult<S extends ZodType<infer O> ? O : unknown>(
          elicitId,
          (result) => {
            safeResolve(result);
          },
          sessionId,
        )
        .then((unsub) => {
          unsubscribe = unsub;
        })
        .catch(async (err) => {
          // Fail fast on subscription error instead of waiting for timeout
          if (settled) return;
          settled = true;
          clearTimeout(timeoutHandle);
          this.pendingElicit = undefined;
          await unsubscribe?.();
          await store.deletePending(sessionId);
          reject(err);
        });

      // Also store local pending elicit (for single-node mode and error handling)
      this.pendingElicit = {
        elicitId,
        requestId,
        timeoutHandle,
        resolve: safeResolve,
        reject: safeReject,
      };
    });
  }

  override get isInitialized(): boolean {
    return this.transport.isInitialized || this.transport.hasPendingInitState;
  }

  override isAnswering(requestId: RequestId): boolean {
    return this.transport.hasStreamOf(requestId);
  }

  override get hasOpenStreams(): boolean {
    return this.transport.openStreamCount > 0 || this.widgetCalls.size > 0;
  }

  /**
   * Resets the transport's initialization state to allow re-initialization.
   * Used when a client retries initialize on an already-initialized session
   * (e.g., after reconnect following session termination).
   */
  override resetForReinitialization(): void {
    this.transport.resetForReinitialization();
    this.logger.info('[StreamableHttpAdapter] Reset transport for re-initialization', {
      sessionId: this.key.sessionId?.slice(0, 20),
    });
  }

  /**
   * Marks this transport as pre-initialized for session recreation.
   * This is needed when recreating a transport from Redis because the
   * original initialize request was processed by a different transport instance.
   *
   * Uses the RecreateableStreamableHTTPServerTransport's public API to set
   * initialization state, avoiding access to private properties.
   */
  override markAsInitialized(): void {
    this.transport.setInitializationState(this.key.sessionId);
    this.logger.info('[StreamableHttpAdapter] Marked transport as pre-initialized for session recreation', {
      sessionId: this.key.sessionId?.slice(0, 20),
      isInitialized: this.transport.isInitialized,
    });
  }
}
