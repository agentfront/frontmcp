import { EventEmitter } from 'node:events';
import { createServer, type Server as HttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Server } from '@modelcontextprotocol/server';

import { NodeStreamableHTTPServerTransport } from '../node-streamable-http';
import { NodeResponse } from '../node-web';

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
};
const HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

async function serve(enableJsonResponse: boolean, parseBody = true) {
  const transport = new NodeStreamableHTTPServerTransport({
    sessionIdGenerator: () => 'session-1',
    enableJsonResponse,
  });
  const mcp = new Server({ name: 'node-transport', version: '1.0.0' }, { capabilities: { tools: {} } });
  mcp.setRequestHandler('tools/list', async () => ({ tools: [] }));
  await mcp.connect(transport);
  const http: HttpServer = createServer((req, res) => {
    if (!parseBody) {
      void transport.handleRequest(req, res);
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
      void transport.handleRequest(req, res, body);
    });
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/`;
  const close = async () => {
    await mcp.close();
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
  };
  return { transport, url, close };
}

describe('NodeStreamableHTTPServerTransport', () => {
  it('answers JSON requests and notifications, and ends the session on DELETE', async () => {
    const { transport, url, close } = await serve(true);
    try {
      const init = await fetch(url, { method: 'POST', headers: HEADERS, body: JSON.stringify(INITIALIZE) });
      expect(init.status).toBe(200);
      expect(init.headers.get('mcp-session-id')).toBe('session-1');
      expect(await init.json()).toMatchObject({ id: 1, result: { serverInfo: { name: 'node-transport' } } });
      expect(transport.sessionId).toBe('session-1');

      const session = { ...HEADERS, 'mcp-session-id': 'session-1', 'mcp-protocol-version': '2025-11-25' };
      const notified = await fetch(url, {
        method: 'POST',
        headers: session,
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });
      expect(notified.status).toBe(202);
      await notified.text();

      const list = await fetch(url, {
        method: 'POST',
        headers: session,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      });
      expect(await list.json()).toEqual({ jsonrpc: '2.0', id: 2, result: { tools: [] } });

      const ended = await fetch(url, { method: 'DELETE', headers: session });
      expect(ended.status).toBe(200);
    } finally {
      await close();
    }
  });

  it('streams an SSE answer and stops a stream when the client goes away', async () => {
    const { url, close } = await serve(false);
    try {
      const init = await fetch(url, { method: 'POST', headers: HEADERS, body: JSON.stringify(INITIALIZE) });
      expect(init.headers.get('content-type')).toContain('text/event-stream');
      expect(await init.text()).toContain('"serverInfo"');

      const aborted = new AbortController();
      const stream = await fetch(url, {
        method: 'GET',
        headers: { accept: 'text/event-stream', 'mcp-session-id': 'session-1', 'mcp-protocol-version': '2025-11-25' },
        signal: aborted.signal,
      });
      expect(stream.status).toBe(200);
      aborted.abort();
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      await close();
    }
  });

  it('refuses a request without a JSON body the way the SDK does', async () => {
    const { url, close } = await serve(true, false);
    try {
      const refused = await fetch(url, { method: 'POST', headers: HEADERS, body: 'not json' });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: { code: -32700 } });
    } finally {
      await close();
    }
  });

  it('passes callbacks, versions and the scope resolver to the web-standard transport', async () => {
    const transport = new NodeStreamableHTTPServerTransport();
    const web = (transport as unknown as { _webStandardTransport: Record<string, unknown> })._webStandardTransport;
    const onclose = jest.fn();
    const onerror = jest.fn();
    const onmessage = jest.fn();
    transport.onclose = onclose;
    transport.onerror = onerror;
    transport.onmessage = onmessage;
    const versions = jest.spyOn(web as never, 'setSupportedProtocolVersions' as never);
    const resolver = jest.spyOn(web as never, 'setScopeChallengeResolver' as never);
    const send = jest.spyOn(web as never, 'send' as never).mockResolvedValue(undefined as never);

    transport.setSupportedProtocolVersions(['2025-11-25']);
    transport.setScopeChallengeResolver(() => undefined);
    await transport.send({ jsonrpc: '2.0', method: 'ping' });
    await transport.start();
    await transport.close();

    expect([transport.onclose, transport.onerror, transport.onmessage]).toEqual([onclose, onerror, onmessage]);
    expect(versions).toHaveBeenCalledWith(['2025-11-25']);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({ jsonrpc: '2.0', method: 'ping' }, undefined);
  });

  it('reads a request without a host, url or method as GET /, and ends a stream that fails', async () => {
    const transport = new NodeStreamableHTTPServerTransport();
    const web = (transport as unknown as { _webStandardTransport: { handleRequest: jest.Mock } })._webStandardTransport;
    let seen: Request | undefined;
    const failing = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.error(new Error('gone')),
    });
    web.handleRequest = jest.fn(async (request: Request) => {
      seen = request;
      return new NodeResponse(failing, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    const res = Object.assign(new EventEmitter(), {
      writableEnded: false,
      writeHead: jest.fn(),
      flushHeaders: jest.fn(),
      write: jest.fn(() => true),
      end: jest.fn(function (this: { writableEnded: boolean }) {
        this.writableEnded = true;
      }),
    });

    await transport.handleRequest({ headers: {} } as IncomingMessage, res as unknown as ServerResponse);

    expect(seen).toMatchObject({ method: 'GET', url: 'http://localhost/', body: null });
    expect(res.writeHead).toHaveBeenCalledWith(200, { 'content-type': 'text/event-stream' });
    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it('reads a relayed body from rawBody, and writes a status text when the response has one', async () => {
    const transport = new NodeStreamableHTTPServerTransport();
    const web = (transport as unknown as { _webStandardTransport: { handleRequest: jest.Mock } })._webStandardTransport;
    let body = '';
    web.handleRequest = jest.fn(async (request: Request) => {
      body = await new Response(request.body).text();
      return new NodeResponse('{}', { status: 202, statusText: 'Accepted' });
    });
    const res = Object.assign(new EventEmitter(), { writeHead: jest.fn(), end: jest.fn() });
    const relayed = { method: 'POST', url: '/mcp', headers: { host: 'node-0' }, rawBody: Buffer.from('{"a":1}') };

    await transport.handleRequest(relayed as unknown as IncomingMessage, res as unknown as ServerResponse);

    expect(body).toBe('{"a":1}');
    expect(res.writeHead).toHaveBeenCalledWith(202, 'Accepted', {});
    expect(res.end).toHaveBeenCalledWith('{}');
  });

  it('ends a stream waiting on a full buffer when the response closes', async () => {
    const transport = new NodeStreamableHTTPServerTransport();
    const web = (transport as unknown as { _webStandardTransport: { handleRequest: jest.Mock } })._webStandardTransport;
    const cancelled = jest.fn();
    const endless = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(new Uint8Array([1])),
      cancel: cancelled,
    });
    web.handleRequest = jest.fn(async () => new NodeResponse(endless, { status: 200 }));
    const res = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
      writeHead: jest.fn(),
      flushHeaders: jest.fn(),
      write: jest.fn(() => {
        setImmediate(() => {
          res.destroyed = true;
          res.emit('close');
        });
        return false;
      }),
      end: jest.fn(),
    });

    await transport.handleRequest({ headers: {} } as IncomingMessage, res as unknown as ServerResponse);

    expect(res.write).toHaveBeenCalledTimes(1);
    expect(cancelled).toHaveBeenCalled();
    expect(res.listenerCount('drain')).toBe(0);
    expect(res.listenerCount('close')).toBe(0);
  });

  it('does not read a stream for a response that closed before it was written', async () => {
    const transport = new NodeStreamableHTTPServerTransport();
    const web = (transport as unknown as { _webStandardTransport: { handleRequest: jest.Mock } })._webStandardTransport;
    const pulled = jest.fn();
    const stream = new ReadableStream<Uint8Array>({ pull: pulled });
    web.handleRequest = jest.fn(async () => new NodeResponse(stream, { status: 200 }));
    const res = Object.assign(new EventEmitter(), {
      destroyed: true,
      writableEnded: false,
      writeHead: jest.fn(),
      flushHeaders: jest.fn(),
      write: jest.fn(() => true),
      end: jest.fn(),
    });

    await transport.handleRequest({ headers: {} } as IncomingMessage, res as unknown as ServerResponse);

    expect(res.write).not.toHaveBeenCalled();
    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it('closes an SSE stream and the standalone stream through the web-standard transport', () => {
    const transport = new NodeStreamableHTTPServerTransport();
    const web = (transport as unknown as { _webStandardTransport: Record<string, unknown> })._webStandardTransport;
    const closeOne = jest.spyOn(web as never, 'closeSSEStream' as never).mockImplementation((() => undefined) as never);
    const closeStandalone = jest
      .spyOn(web as never, 'closeStandaloneSSEStream' as never)
      .mockImplementation((() => undefined) as never);

    transport.closeSSEStream(7);
    transport.closeStandaloneSSEStream();

    expect(closeOne).toHaveBeenCalledWith(7);
    expect(closeStandalone).toHaveBeenCalledTimes(1);
  });
});
