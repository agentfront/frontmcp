/**
 * A Durable Object's persistent MCP session is registered with the scope's
 * notifications, as a Node session is, so a broadcast reaches its standalone
 * GET stream (#1620). Closing the session's server unregisters it.
 */
import 'reflect-metadata';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import type { LocalPrimaryAuth } from '../../auth/instances/instance.local-primary-auth';
import { App, Channel, ChannelContext, Tool, ToolContext, type ChannelNotification } from '../../common';
import { type Scope } from '../../scope/scope.instance';
import { runHttpRequestFlowWeb } from '../web-fetch-handler';
import { buildPersistentWebStandardMcp, type WebStandardMcpPair } from '../web-standard-mcp';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@Tool({ name: 'read_roots', inputSchema: {} })
class ReadRootsTool extends ToolContext {
  async execute() {
    const { authInfo, scope } = this;
    return { roots: await scope.notifications.listRoots(authInfo.sessionId ?? '', { authInfo, timeout: 1_000 }) };
  }
}

@Tool({ name: 'read_roots_unawaited', inputSchema: {} })
class ReadRootsUnawaitedTool extends ToolContext {
  async execute() {
    const { authInfo, scope } = this;
    void scope.notifications.listRoots(authInfo.sessionId ?? '', { authInfo, timeout: 100 });
    return { asked: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool, ReadRootsTool, ReadRootsUnawaitedTool] })
class DeskApp {}

@Channel({ name: 'alerts', source: { type: 'manual' }, audience: { sub: 'ada' } })
class AlertsChannel extends ChannelContext {
  async onEvent(payload: unknown): Promise<ChannelNotification> {
    return { content: String(payload) };
  }
}

@App({ id: 'watch', name: 'Watch', channels: [AlertsChannel] })
class WatchApp {}

const PROTOCOL = '2025-06-18';
const SESSION_ID = 'durable-session-1';

const servers: TestFetchServer[] = [];

afterAll(async () => {
  await disposeServers(servers);
});

async function send(
  scope: Scope,
  pair: WebStandardMcpPair,
  method: 'GET' | 'POST',
  body?: unknown,
  token?: string,
): Promise<Response> {
  const isInitialize = (body as { method?: string } | undefined)?.method === 'initialize';
  const response = await runHttpRequestFlowWeb(
    scope,
    new Request('http://localhost/', {
      method,
      headers: {
        accept: method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL,
        ...(token !== undefined && { authorization: `Bearer ${token}` }),
        ...(body !== undefined && { 'content-type': 'application/json' }),
        ...(!isInitialize && { 'mcp-session-id': SESSION_ID }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    }),
    { persistent: pair },
  );
  if (!response) throw new Error('the flow produced no response');
  return response;
}

/** Reads a stream step by step: `until` gives all that came up to a marker, or to the end. */
function readerOf(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let received = '';
  const until = async (marker: string): Promise<string> => {
    while (!received.includes(marker)) {
      const { done, value } = await reader.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
    }
    return received;
  };
  return { until, cancel: () => reader.cancel() };
}

async function readUntil(stream: ReadableStream<Uint8Array>, marker: string): Promise<string> {
  const reader = readerOf(stream);
  const received = await reader.until(marker);
  await reader.cancel();
  return received;
}

/** Opens the session as a client that declares `roots`. */
async function openWithRoots(scope: Scope, pair: WebStandardMcpPair): Promise<void> {
  const clientInfo = { name: 'owner', version: '1.0.0' };
  const params = { protocolVersion: PROTOCOL, capabilities: { roots: {} }, clientInfo };
  await (await send(scope, pair, 'POST', { jsonrpc: '2.0', id: 1, method: 'initialize', params })).text();
  await send(scope, pair, 'POST', { jsonrpc: '2.0', method: 'notifications/initialized' });
}

describe('buildPersistentWebStandardMcp notifications', () => {
  it("delivers a broadcast on the session's standalone GET stream and unregisters on close", async () => {
    const server = await createTestFetchServer({
      info: { name: 'persistent-notify', version: '1.0.0' },
      apps: [DeskApp],
    });
    servers.push(server);
    const scope = server.instance.getScopes()[0] as Scope;
    const registeredBefore = scope.notifications.serverCount;

    const pair = await buildPersistentWebStandardMcp(scope, { sessionId: SESSION_ID });
    expect(scope.notifications.serverCount).toBe(registeredBefore + 1);

    const init = await send(scope, pair, 'POST', {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'owner', version: '1.0.0' } },
    });
    await init.body?.cancel();
    await send(scope, pair, 'POST', { jsonrpc: '2.0', method: 'notifications/initialized' });
    const stream = await send(scope, pair, 'GET');
    expect(stream.status).toBe(200);

    const received = readUntil(stream.body as ReadableStream<Uint8Array>, 'list_changed');
    scope.notifications.broadcastNotification('notifications/tools/list_changed');
    expect(await received).toContain('notifications/tools/list_changed');

    await pair.mcpServer.close();
    expect(scope.notifications.serverCount).toBe(registeredBefore);
  });

  it('asks for the roots on the stream of the call, each time it is built under ids of its own', async () => {
    const server = await createTestFetchServer({
      info: { name: 'persistent-roots', version: '1.0.0' },
      apps: [DeskApp],
    });
    servers.push(server);
    const scope = server.instance.getScopes()[0] as Scope;
    const roots = [{ uri: 'file:///workspace' }];
    const ids: number[] = [];

    for (const _built of ['at first', 'again']) {
      const pair = await buildPersistentWebStandardMcp(scope, { sessionId: SESSION_ID });
      await openWithRoots(scope, pair);
      const call = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_roots', arguments: {} } };
      const messages = readerOf((await send(scope, pair, 'POST', call)).body as ReadableStream<Uint8Array>);

      const id = Number(/"id":(\d+)/.exec(await messages.until('roots/list'))?.[1]);
      ids.push(id);
      expect((await send(scope, pair, 'POST', { jsonrpc: '2.0', id, result: { roots } })).status).toBe(202);

      expect(await messages.until('"result"')).toContain(JSON.stringify({ roots }));
      await pair.mcpServer.close();
    }

    expect(ids[0]).not.toBe(ids[1]);
  });

  it('tells the client that a question ended on its standalone GET stream once the call was answered', async () => {
    const server = await createTestFetchServer({
      info: { name: 'persistent-cancel', version: '1.0.0' },
      apps: [DeskApp],
    });
    servers.push(server);
    const scope = server.instance.getScopes()[0] as Scope;
    const pair = await buildPersistentWebStandardMcp(scope, { sessionId: SESSION_ID });
    await openWithRoots(scope, pair);
    const stream = await send(scope, pair, 'GET');
    const params = { name: 'read_roots_unawaited', arguments: {} };

    const called = await (
      await send(scope, pair, 'POST', { jsonrpc: '2.0', id: 2, method: 'tools/call', params })
    ).text();
    const id = /"method":"roots\/list".*?"id":(\d+)|"id":(\d+).*?"method":"roots\/list"/.exec(called);

    const received = await readUntil(stream.body as ReadableStream<Uint8Array>, 'notifications/cancelled');
    expect(received).toContain(`"requestId":${id?.[1] ?? id?.[2]}`);
    await pair.mcpServer.close();
  });

  it('delivers a channel message for one user to the session of that user', async () => {
    const server = await createTestFetchServer({
      info: { name: 'persistent-channel', version: '1.0.0' },
      apps: [WatchApp],
      channels: { enabled: true },
      auth: { mode: 'local', expectedAudience: 'http://localhost' },
    });
    servers.push(server);
    const scope = server.instance.getScopes()[0] as Scope;
    const auth = scope.auth as unknown as LocalPrimaryAuth;
    const issuer = auth.issuerFor({ headers: { host: 'localhost' }, protocol: 'http', path: '/', url: '/' } as never);
    const token = await auth.signAccessToken({ sub: 'ada' }, ['read'], 'http://localhost', undefined, issuer);
    const pair = await buildPersistentWebStandardMcp(scope, { sessionId: SESSION_ID });

    const params = {
      protocolVersion: PROTOCOL,
      capabilities: { experimental: { 'claude/channel': {} } },
      clientInfo: { name: 'owner', version: '1.0.0' },
    };
    const init = await send(scope, pair, 'POST', { jsonrpc: '2.0', id: 1, method: 'initialize', params }, token);
    expect(init.status).toBe(200);
    await init.text();
    await send(scope, pair, 'POST', { jsonrpc: '2.0', method: 'notifications/initialized' }, token);
    const stream = await send(scope, pair, 'GET', undefined, token);
    expect(stream.status).toBe(200);

    const received = readUntil(stream.body as ReadableStream<Uint8Array>, 'the export is ready');
    await scope.channels?.findByName('alerts')?.handleEvent('the export is ready');
    expect(await received).toContain('notifications/claude/channel');

    await pair.mcpServer.close();
  });
});
