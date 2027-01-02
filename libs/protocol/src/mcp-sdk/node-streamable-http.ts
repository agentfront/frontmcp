// The Node.js Streamable HTTP transport of the CommonJS build (dist/mcp/node.js): the SDK's web-standard transport,
// answered with NodeResponses written straight to the socket instead of through @hono/node-server (#948).
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';

import {
  WebStandardStreamableHTTPServerTransport,
  type AuthInfo,
  type JSONRPCMessage,
  type Transport,
  type TransportSendOptions,
  type WebStandardStreamableHTTPServerTransportOptions,
} from '@modelcontextprotocol/server';

import { NodeHeaders, nodeResponses, type NodeResponse } from './node-web';

type WebTransport = WebStandardStreamableHTTPServerTransport;
type IncomingRequest = IncomingMessage & { auth?: AuthInfo };

// A relayed request carries its body as `rawBody`, as @hono/node-server reads it
function bodyOf(req: IncomingMessage & { rawBody?: unknown }): ReadableStream {
  const { rawBody } = req;
  if (!(rawBody instanceof Uint8Array)) return Readable.toWeb(req) as ReadableStream;
  return new ReadableStream({
    start(controller) {
      controller.enqueue(rawBody);
      controller.close();
    },
  });
}

function webRequestOf(req: IncomingMessage, signal: AbortSignal): Request {
  const headers = new NodeHeaders(req.headers);
  let body: ReadableStream | null | undefined;
  const request = {
    method: req.method ?? 'GET',
    url: `http://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`,
    headers,
    signal,
    get body() {
      body ??= request.method === 'GET' || request.method === 'HEAD' ? null : bodyOf(req);
      return body;
    },
  };
  return request as unknown as Request;
}

// Whether the response can take more after a full buffer: false once it closes or fails first
function drained(res: ServerResponse): Promise<boolean> {
  return new Promise((resolve) => {
    const settle = (writable: boolean) => (): void => {
      res.off('drain', onDrain);
      res.off('close', onClose);
      res.off('error', onClose);
      resolve(writable);
    };
    const onDrain = settle(true);
    const onClose = settle(false);
    res.once('drain', onDrain);
    res.once('close', onClose);
    res.once('error', onClose);
  });
}

async function writeResponse(
  response: NodeResponse,
  res: ServerResponse,
  streamBody: (body: ReadableStream<Uint8Array>) => ReadableStream<Uint8Array>,
): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  if (response.statusText) res.writeHead(response.status, response.statusText, headers);
  else res.writeHead(response.status, headers);
  const { body } = response;
  if (body === null || typeof body === 'string' || body instanceof Uint8Array) {
    res.end(body ?? undefined);
    return;
  }
  // An SSE stream may send nothing for a while: the client gets its status and headers now
  res.flushHeaders();
  const reader = streamBody(body).getReader();
  const cancel = (): void => void reader.cancel().catch(() => undefined);
  res.once('close', cancel);
  try {
    if (res.destroyed) return cancel();
    for (;;) {
      const { done, value } = await reader.read();
      if (done || res.destroyed) break;
      if (!res.write(value) && !(await drained(res))) break;
    }
  } catch {
    // The client went away while the stream was open
  } finally {
    res.off('close', cancel);
    if (!res.writableEnded) res.end();
  }
}

/** The MCP SDK's `NodeStreamableHTTPServerTransport`, with the same options, members and `handleRequest(req, res, body)`. */
export class NodeStreamableHTTPServerTransport implements Transport {
  protected _webStandardTransport: WebTransport;

  constructor(options: WebStandardStreamableHTTPServerTransportOptions = {}) {
    this._webStandardTransport = new WebStandardStreamableHTTPServerTransport(options);
  }

  get sessionId(): string | undefined {
    return this._webStandardTransport.sessionId;
  }

  get onclose(): WebTransport['onclose'] {
    return this._webStandardTransport.onclose;
  }

  set onclose(handler: WebTransport['onclose']) {
    this._webStandardTransport.onclose = handler;
  }

  get onerror(): WebTransport['onerror'] {
    return this._webStandardTransport.onerror;
  }

  set onerror(handler: WebTransport['onerror']) {
    this._webStandardTransport.onerror = handler;
  }

  get onmessage(): WebTransport['onmessage'] {
    return this._webStandardTransport.onmessage;
  }

  set onmessage(handler: WebTransport['onmessage']) {
    this._webStandardTransport.onmessage = handler;
  }

  start(): Promise<void> {
    return this._webStandardTransport.start();
  }

  close(): Promise<void> {
    return this._webStandardTransport.close();
  }

  send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    return this._webStandardTransport.send(message, options);
  }

  setSupportedProtocolVersions(versions: string[]): void {
    this._webStandardTransport.setSupportedProtocolVersions(versions);
  }

  setScopeChallengeResolver(resolver: Parameters<WebTransport['setScopeChallengeResolver']>[0]): void {
    this._webStandardTransport.setScopeChallengeResolver(resolver);
  }

  closeSSEStream(requestId: Parameters<WebTransport['closeSSEStream']>[0]): void {
    this._webStandardTransport.closeSSEStream(requestId);
  }

  closeStandaloneSSEStream(): void {
    this._webStandardTransport.closeStandaloneSSEStream();
  }

  /** The stream written to `res` for an SSE answer: `body` itself, unless a subclass puts another before it. */
  protected streamBody(body: ReadableStream<Uint8Array>, _res: ServerResponse): ReadableStream<Uint8Array> {
    return body;
  }

  async handleRequest(req: IncomingRequest, res: ServerResponse, parsedBody?: unknown): Promise<void> {
    const aborted = new AbortController();
    const abort = (): void => aborted.abort();
    res.once('close', abort);
    try {
      const response = await nodeResponses.run(true, () =>
        this._webStandardTransport.handleRequest(webRequestOf(req, aborted.signal), { authInfo: req.auth, parsedBody }),
      );
      await writeResponse(response as unknown as NodeResponse, res, (body) => this.streamBody(body, res));
    } finally {
      res.off('close', abort);
    }
  }
}
