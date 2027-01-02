import {
  EVENTS_METHODS,
  isJSONRPCErrorResponse,
  isJSONRPCNotification,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  MCP_20260728_META,
  PROTOCOL_2026_07_28,
  type JSONRPCMessage,
  type JSONRPCNotification,
  type JSONRPCRequest,
  type RequestId,
  type Transport,
} from '@frontmcp/protocol';

import { servesClaudeCodeChannels } from '../channel/channel.utils';
import {
  authInfoFromAuthorization,
  ServerRequestTokens,
  type Authorization,
  type HttpOutput,
  type HttpReadableLike,
  type StdioRequestOrigin,
} from '../common';
import { type Scope } from '../scope';
import {
  INITIALIZE_PROTOCOL_VERSIONS,
  isProtocol20260728Request,
  resolveTaskPrincipal,
  unsupportedProtocolVersionError,
} from './mcp-20260728';
import { mcpFlowErrorOutput, mcpRefusal, requestIdRefusalOf } from './mcp-refusal';

type SendOptions = Parameters<Transport['send']>[1];
type MessageExtra = Parameters<NonNullable<Transport['onmessage']>>[1];

export interface StdioRevisionRouterOptions {
  scope: Scope;
  /** Names the connection; it owns the tasks its 2026-07-28 requests create when no `authorization` names a caller. */
  principal: string;
  /** The caller `auth.stdio` names: every request is served as this caller, who owns its tasks. */
  authorization?: Authorization;
}

/** The streams the client ends by cancelling them, so they never owe a reply. */
const STREAM_METHODS = new Set<string>(['subscriptions/listen', EVENTS_METHODS.stream]);
const EVENT_SEPARATOR = '\n\n';
const EVENT_DATA_FIELD = 'data:';

function eventData(event: string): string {
  return event
    .split('\n')
    .filter((line) => line.startsWith(EVENT_DATA_FIELD))
    .map((line) => line.slice(EVENT_DATA_FIELD.length).trimStart())
    .join('\n');
}

async function* eventStreamMessages(stream: AsyncIterable<Uint8Array>): AsyncGenerator<JSONRPCMessage> {
  const decoder = new TextDecoder();
  let pending = '';
  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true });
    let boundary = pending.indexOf(EVENT_SEPARATOR);
    while (boundary !== -1) {
      const data = eventData(pending.slice(0, boundary));
      pending = pending.slice(boundary + EVENT_SEPARATOR.length);
      if (data) yield JSON.parse(data) as JSONRPCMessage;
      boundary = pending.indexOf(EVENT_SEPARATOR);
    }
  }
}

function isAsyncIterable(stream: HttpReadableLike): stream is AsyncIterable<Uint8Array> {
  return Symbol.asyncIterator in stream;
}

function cancelledRequestId(message: JSONRPCMessage): RequestId | undefined {
  if (!isJSONRPCNotification(message) || message.method !== 'notifications/cancelled') return undefined;
  const requestId = message.params?.['requestId'];
  return typeof requestId === 'string' || typeof requestId === 'number' ? requestId : undefined;
}

function internalError(id: RequestId): JSONRPCMessage {
  return { jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error' } };
}

/** The revision a 2026-07-28 request asks for: the one its `_meta` names, or 2026-07-28 when it names none. */
function requestedRevision(request: JSONRPCRequest): string {
  const declared = request.params?._meta?.[MCP_20260728_META.protocolVersion];
  return typeof declared === 'string' ? declared : PROTOCOL_2026_07_28;
}

/** Runs MCP 2026-07-28 messages through `handle:mcp-20260728`, and passes the rest to the session-era server. */
export class StdioRevisionRouter implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: Transport['onmessage'];

  private readonly inFlight = new Map<RequestId, AbortController>();
  private readonly awaitingReply = new Set<RequestId>();
  private readonly idleWaiters = new Set<() => void>();

  /** `initialize` makes the connection session-era for good; a 2026-07-28 message first makes it stateless. */
  private era: 'unknown' | 'legacy' | 'modern' = 'unknown';

  constructor(
    private readonly inner: Transport,
    private readonly options: StdioRevisionRouterOptions,
  ) {}

  async start(): Promise<void> {
    this.inner.onmessage = (message, extra) => this.route(message, extra);
    this.inner.onerror = (error) => this.onerror?.(error);
    this.inner.onclose = () => {
      this.cancelAll();
      this.onclose?.();
    };
    await this.inner.start();
  }

  async send(message: JSONRPCMessage, options?: SendOptions): Promise<void> {
    // A stateless client has no session, so it gets no session broadcasts (list changes, channel events).
    if (this.era === 'modern' && isJSONRPCNotification(message)) return;
    try {
      await this.inner.send(message, options);
    } finally {
      const repliedTo = isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message) ? message.id : undefined;
      if (repliedTo !== undefined) this.replied(repliedTo);
    }
  }

  async close(): Promise<void> {
    this.cancelAll();
    await this.inner.close();
  }

  /** Resolves once every request received so far has had its reply written, or after `timeoutMs`. */
  whenIdle(timeoutMs: number): Promise<void> {
    if (this.awaitingReply.size === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.idleWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.idleWaiters.add(done);
    });
  }

  private replied(id: RequestId): void {
    this.awaitingReply.delete(id);
    if (this.awaitingReply.size === 0) for (const done of [...this.idleWaiters]) done();
  }

  private route(message: JSONRPCMessage, extra?: MessageExtra): void {
    const refusal = requestIdRefusalOf(message);
    if (refusal) {
      const { body } = mcpRefusal(refusal);
      this.inner.send(body as JSONRPCMessage).catch((error: Error) => this.onerror?.(error));
      return;
    }
    if (isJSONRPCRequest(message) && !STREAM_METHODS.has(message.method)) this.awaitingReply.add(message.id);
    const cancelled = cancelledRequestId(message);
    if (cancelled !== undefined) {
      // A cancelled request gets no reply.
      this.replied(cancelled);
      if (this.abortsModernRequest(cancelled)) return;
    }

    if ((isJSONRPCRequest(message) || isJSONRPCNotification(message)) && this.servesModern(message)) {
      if (servesClaudeCodeChannels(this.options.scope)) {
        if (isJSONRPCRequest(message)) void this.declineModern(message);
        return;
      }
      if (this.era === 'unknown') this.era = 'modern';
      void this.serveModern(message);
      return;
    }

    if (isJSONRPCRequest(message) && message.method === 'initialize') this.era = 'legacy';
    this.onmessage?.(message, extra);
  }

  private servesModern(message: JSONRPCRequest | JSONRPCNotification): boolean {
    const configured = this.options.scope.metadata.transport?.defaultProtocolVersion ?? 'legacy';
    return isProtocol20260728Request({
      headers: undefined,
      body: message,
      defaultVersion: this.era === 'legacy' ? 'legacy' : configured,
    });
  }

  /** Answers `-32022` with the revisions `initialize` negotiates: Claude Code delivers channels only to a session. */
  private async declineModern(request: JSONRPCRequest): Promise<void> {
    const error = unsupportedProtocolVersionError(requestedRevision(request), INITIALIZE_PROTOCOL_VERSIONS);
    // Also for a stream, which is not awaited while it is served
    this.awaitingReply.add(request.id);
    try {
      await this.send({ jsonrpc: '2.0', id: request.id, error });
    } catch (cause) {
      this.options.scope.logger.child('StdioRevisionRouter').error('failed to decline a 2026-07-28 request', {
        method: request.method,
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }

  private abortsModernRequest(requestId: RequestId): boolean {
    const controller = this.inFlight.get(requestId);
    if (!controller) return false;

    this.inFlight.delete(requestId);
    controller.abort();
    return true;
  }

  private async serveModern(message: JSONRPCRequest | JSONRPCNotification): Promise<void> {
    const id = isJSONRPCRequest(message) ? message.id : undefined;
    const controller = new AbortController();
    if (id !== undefined) this.inFlight.set(id, controller);

    try {
      const output = await this.runFlow(message, controller.signal);
      if (id !== undefined) await this.reply(output, id, controller.signal);
    } catch (error) {
      this.options.scope.logger.child('StdioRevisionRouter').error('failed to serve a 2026-07-28 message', {
        method: message.method,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (id !== undefined) {
        if (this.inFlight.get(id) === controller) this.inFlight.delete(id);
        this.replied(id);
      }
    }
  }

  private get callerPrincipal(): string {
    const { authorization, principal } = this.options;
    return authorization ? resolveTaskPrincipal({ ...authInfoFromAuthorization(authorization) }) : principal;
  }

  private async runFlow(
    message: JSONRPCRequest | JSONRPCNotification,
    signal: AbortSignal,
  ): Promise<HttpOutput | undefined> {
    const { authorization } = this.options;
    const origin: StdioRequestOrigin = { principal: this.callerPrincipal, signal };
    const request = {
      method: 'POST',
      path: '/',
      url: '/',
      headers: {},
      query: {},
      body: message,
      [ServerRequestTokens.stdio]: origin,
      ...(authorization && { [ServerRequestTokens.auth]: authorization }),
    };
    try {
      return await this.options.scope.runFlow('handle:mcp-20260728', { request, response: {} });
    } catch (error) {
      return mcpFlowErrorOutput(error, { body: message, logger: this.options.scope.logger });
    }
  }

  private async reply(output: HttpOutput | undefined, id: RequestId, signal: AbortSignal): Promise<void> {
    if (output?.kind === 'sse' && isAsyncIterable(output.stream)) {
      for await (const message of eventStreamMessages(output.stream)) {
        if (signal.aborted) return;
        await this.inner.send(message);
      }
      return;
    }

    if (signal.aborted) return;
    const body = output?.kind === 'json' ? output.body : undefined;
    const isReply = isJSONRPCResultResponse(body) || isJSONRPCErrorResponse(body);
    await this.inner.send(isReply ? body : internalError(id));
  }

  private cancelAll(): void {
    for (const controller of this.inFlight.values()) controller.abort();
    this.inFlight.clear();
    for (const id of [...this.awaitingReply]) this.replied(id);
  }
}
