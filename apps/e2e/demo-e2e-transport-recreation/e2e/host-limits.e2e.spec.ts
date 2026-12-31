/**
 * What the HTTP host of a running server does with requests that never finish, clients that come back, a session store
 * that is away, and its own end.
 */
import { once } from 'node:events';
import * as http from 'node:http';
import * as net from 'node:net';
import { join } from 'node:path';

import { expect, TestServer } from '@frontmcp/testing';
import { mkdtemp, rm } from '@frontmcp/utils';

const JSON_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

describe('the HTTP host of a running server', () => {
  let directory: string;
  let server: TestServer;
  let port: number;
  let url: string;

  beforeAll(async () => {
    directory = await mkdtemp(join('/tmp', 'host-limits-'));
    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-transport-recreation/src/main.host-limits.ts',
      project: 'demo-e2e-transport-recreation',
      env: { EVENTS_FILE: join(directory, 'events.sqlite') },
    });
    port = server.info.port;
    url = `http://127.0.0.1:${port}/`;
  });

  afterAll(async () => {
    await server?.stop();
    await rm(directory, { recursive: true, force: true });
  });

  const post = (body: object, headers: Record<string, string> = {}) =>
    fetch(url, { method: 'POST', headers: { ...JSON_HEADERS, ...headers }, body: JSON.stringify(body) });

  async function openSession(): Promise<string> {
    const response = await post({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0.0' } },
    });
    await response.text();
    return response.headers.get('mcp-session-id') ?? '';
  }

  /** Sends the head of a request and the start of its body; resolves to the status it is answered with. */
  function unfinished(): { status: Promise<number>; leave(): void } {
    const headers = { ...JSON_HEADERS, 'content-length': '1000' };
    const request = http.request({ host: '127.0.0.1', port, method: 'POST', headers, agent: false });
    const status = new Promise<number>((resolve, reject) => {
      request.on('response', (response) => resolve(response.resume().statusCode ?? 0)).on('error', reject);
    });
    status.catch(() => undefined);
    request.write('{"jsonrpc"');
    return { status, leave: () => request.destroy() };
  }

  it('answers the body that waits longest with 503 once maxPendingBodies are open, and still serves others', async () => {
    const waiting: Array<ReturnType<typeof unfinished>> = [];
    for (let open = 0; open < 4; open++) {
      waiting.push(unfinished());
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    expect(await waiting[0].status).toBe(503);
    expect(await openSession()).not.toBe('');
    for (const { leave } of waiting) leave();
  });

  it('ends an upload behind an open stream of its connection once it waits longest', async () => {
    const sessionId = await openSession();
    const headOf = (method: string, headers: Record<string, string>) =>
      [`${method} / HTTP/1.1`, ...Object.entries(headers).map((header) => header.join(': ')), '\r\n'].join('\r\n');
    const connection = net.connect(port, '127.0.0.1').on('error', () => undefined);
    const ended = new Promise((resolve) => connection.once('close', resolve));
    const listening = { host: `127.0.0.1:${port}`, accept: 'text/event-stream', 'mcp-session-id': sessionId };
    connection.write(headOf('GET', listening));
    const [answer] = (await once(connection, 'data')) as [Buffer];
    connection.write(headOf('POST', { host: `127.0.0.1:${port}`, ...JSON_HEADERS, 'content-length': '1000' }) + '{');

    const later: Array<ReturnType<typeof unfinished>> = [];
    for (let open = 0; open < 3; open++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      later.push(unfinished());
    }
    await ended;

    expect(answer.toString()).toContain('HTTP/1.1 200');
    expect(await openSession()).not.toBe('');
    for (const { leave } of later) leave();
  });

  it('lets a client go on listening after an event the server does not know', async () => {
    const sessionId = await openSession();
    const headers = { accept: 'text/event-stream', 'mcp-session-id': sessionId, 'last-event-id': 'from-before:7' };
    const stream = await fetch(url, { headers });

    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    await stream.body?.cancel();
  });

  it('serves a client of the older HTTP+SSE transport', async () => {
    const stream = await fetch(`${url}sse`, { headers: { accept: 'text/event-stream' } });
    const reader = stream.body?.getReader();
    let received = '';
    const until = async (text: string) => {
      while (!received.includes(text)) received += new TextDecoder().decode((await reader?.read())?.value);
      return received;
    };
    const endpoint = new URL(/data: (.*)/.exec(await until('\n\n'))?.[1] ?? '', url);
    const params = { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0.0' } };
    const body = JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'initialize', params });

    const taken = await fetch(endpoint, { method: 'POST', headers: JSON_HEADERS, body });

    expect(taken.status).toBe(202);
    expect(await until('"id":9')).toContain('serverInfo');
    await reader?.cancel();
  });

  it('answers a DELETE with 503 while the session store was not reached', async () => {
    const response = await fetch(url, { method: 'DELETE', headers: { 'mcp-session-id': await openSession() } });

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toEqual(expect.any(String));
    expect(await response.json()).toMatchObject({ error: { data: { code: 'SESSION_END_UNCONFIRMED' } } });
  });

  it('answers without CORS headers when the function of http.cors.origin does not', async () => {
    const answerTo = (origin: string) => fetch(`${url}healthz`, { headers: { origin } });

    const allowed = await answerTo('https://desk.example.com');
    const unanswered = await answerTo('https://never.example.com');

    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://desk.example.com');
    expect(unanswered.status).toBe(200);
    expect(unanswered.headers.get('access-control-allow-origin')).toBeNull();
  }, 30_000);

  it('stops at once although a client holds a connection it never used', async () => {
    const spare = net.connect(port, '127.0.0.1');
    await new Promise((resolve) => spare.once('connect', resolve));
    const ended = new Promise((resolve) => spare.once('close', resolve));

    const startedAt = Date.now();
    process.kill(server.info.pid as number, 'SIGTERM');
    await ended;

    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });
});
