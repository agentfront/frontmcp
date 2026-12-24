/**
 * On protocol 2026-07-28 a client cancels a request over HTTP by closing it: the tool that serves it gets the abort on
 * `this.signal`, on a Node host and on a web runtime, whether the answer is one JSON object or a stream.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { MCP_20260728_META, PROTOCOL_2026_07_28 } from '@frontmcp/protocol';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

let started: (signal: AbortSignal | undefined) => void = () => undefined;
let release: () => void = () => undefined;

@Tool({ name: 'held', description: 'Answers once the test releases it', inputSchema: {} })
class HeldTool extends ToolContext {
  async execute() {
    const released = new Promise<void>((resolve) => (release = resolve));
    started(this.signal);
    await released;
    return 'released';
  }
}

@App({ id: 'cancel', name: 'cancel', tools: [HeldTool] })
class CancelApp {}

const CONFIG: FrontMcpConfigInput = {
  info: { name: 'cancel', version: '1.0.0' },
  apps: [CancelApp],
  logging: { level: LogLevel.Off },
};

const HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  'mcp-protocol-version': PROTOCOL_2026_07_28,
  'mcp-method': 'tools/call',
  'mcp-name': 'held',
};

const bodyWith = (meta: Record<string, unknown>) =>
  JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'held',
      arguments: {},
      _meta: {
        [MCP_20260728_META.protocolVersion]: PROTOCOL_2026_07_28,
        [MCP_20260728_META.clientInfo]: { name: 'spec-client', version: '1.0.0' },
        [MCP_20260728_META.clientCapabilities]: {},
        ...meta,
      },
    },
  });

/** A request in work: its answer as text, and how its client closes it. */
interface SentRequest {
  answer: Promise<string>;
  close(): void;
}

function sendToNode(node: http.Server, body: string): SentRequest {
  const { port } = node.address() as AddressInfo;
  const request = http.request({ port, host: '127.0.0.1', method: 'POST', headers: HEADERS, agent: false });
  const answer = new Promise<string>((resolve, reject) => {
    request.on('error', reject);
    request.on('response', (response) => {
      let text = '';
      response.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
      response.on('end', () => resolve(text));
      response.on('error', reject);
    });
  });
  request.end(body);
  return { answer, close: () => request.destroy() };
}

function sendToWeb({ handler }: TestFetchServer, body: string): SentRequest {
  const closed = new AbortController();
  const request = new Request('http://localhost/', { method: 'POST', headers: HEADERS, body, signal: closed.signal });
  return { answer: handler(request).then((response) => response.text()), close: () => closed.abort() };
}

const aborted = (signal: AbortSignal) =>
  new Promise<string>((resolve) => {
    if (signal.aborted) resolve('aborted');
    signal.addEventListener('abort', () => resolve('aborted'));
  });

describe('a 2026-07-28 request its client closes', () => {
  let node: http.Server;
  let web: TestFetchServer;
  const hosts: Record<string, (body: string) => SentRequest> = {
    'a Node host': (body) => sendToNode(node, body),
    'a web runtime': (body) => sendToWeb(web, body),
  };
  const ANSWERS: Array<[answer: string, meta: Record<string, unknown>]> = [
    ['one JSON object', {}],
    ['a stream', { progressToken: 'held-1' }],
  ];

  beforeAll(async () => {
    node = http.createServer((await FrontMcpInstance.createHandler(CONFIG)) as http.RequestListener);
    await new Promise<void>((resolve) => node.listen(0, '127.0.0.1', resolve));
    web = await createTestFetchServer(CONFIG);
  });

  afterEach(() => release());

  afterAll(async () => {
    await web.instance.shutdown();
    await new Promise<void>((resolve) => {
      node.close(() => resolve());
      node.closeAllConnections();
    });
  });

  /** Calls the tool, and resolves with its signal once it runs. */
  async function heldCall(host: string, meta: Record<string, unknown>) {
    const running = new Promise<AbortSignal>((resolve, reject) => {
      started = (signal) => (signal ? resolve(signal) : reject(new Error('the tool has no signal')));
    });
    const sent = hosts[host](bodyWith(meta));
    const early = sent.answer.then((text) => Promise.reject(new Error(`answered before the tool ran: ${text}`)));
    return { ...sent, signal: await Promise.race([running, early]) };
  }

  describe.each(Object.keys(hosts))('on %s', (host) => {
    it.each(ANSWERS)('aborts the signal of its tool, when it is answered with %s', async (_answer, meta) => {
      const call = await heldCall(host, meta);
      expect(call.signal.aborted).toBe(false);

      call.close();

      expect(await aborted(call.signal)).toBe('aborted');
      release();
      await call.answer.catch(() => undefined);
    });

    it.each(ANSWERS)('leaves the signal alone after its answer, %s', async (_answer, meta) => {
      const call = await heldCall(host, meta);
      release();
      expect(await call.answer).toContain('released');

      call.close();
      // Once a later request is answered, the host has handled the close of this one
      const next = await heldCall(host, meta);
      release();
      await next.answer;

      expect(call.signal.aborted).toBe(false);
    });
  });
});
