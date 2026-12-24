/**
 * An event that asks a remote app about the owner of a webhook subscription. A later check runs in a request of that
 * owner without a token, so the remote app is called with the server's own credentials, or with those its mapper makes for
 * the owner.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { z } from '@frontmcp/lazy-zod';
import { generateStandardWebhookSecret } from '@frontmcp/utils';

import { createTestCallers, type TestCallers } from '../../__test-utils__/helpers/callers.helpers';
import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { startWebhookHost, type WebhookHost } from '../../__test-utils__/helpers/webhook-host.helpers';
import { App, event, LogLevel, Tool, ToolContext, type RemoteAuthConfig } from '../../common';
import { mcpClientServiceOf } from '../../remote-mcp/remote-entries';
import { HealthChecker } from '../../remote-mcp/resilience/health-check';
import { type Scope } from '../../scope/scope.instance';
import { type EventSubscriptions } from '../subscription/event-subscriptions';

/** The `Authorization` of each tool call the remote app got. */
const calls: Array<string | undefined> = [];

const RESULTS: Record<string, unknown> = {
  initialize: {
    protocolVersion: '2025-06-18',
    capabilities: { tools: {} },
    serverInfo: { name: 'crm', version: '1.0.0' },
  },
  'tools/list': { tools: [{ name: 'access', inputSchema: { type: 'object' } }] },
  'tools/call': { content: [{ type: 'text', text: 'allowed' }] },
};

/** A remote MCP server that answers anyone. */
const crm = http.createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => chunks.push(chunk));
  request.on('end', () => {
    if (request.method !== 'POST') return void response.writeHead(405).end();
    const { id, method } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method: string };
    if (id === undefined) return void response.writeHead(202).end();
    if (method === 'tools/call') calls.push(request.headers.authorization);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id, result: RESULTS[method] ?? {} }));
  });
});

const noteShared = event({
  name: 'note.shared',
  payloadSchema: z.object({ text: z.string() }),
  async authorize() {
    await this.callTool('crm:access', {});
  },
});

@Tool({ name: 'post_note', inputSchema: {} })
class PostNoteTool extends ToolContext {
  async execute() {
    const { matched } = await this.events.publish(noteShared, { text: 'hello' });
    return { matched };
  }
}

@App({ id: 'notes', name: 'Notes', tools: [PostNoteTool], events: [noteShared] })
class NotesApp {}

describe('an event that asks a remote app about the owner of a webhook subscription', () => {
  let callers: TestCallers;
  let host: WebhookHost;
  let server: TestFetchServer;

  const scope = () => server.instance.getScopes()[0] as Scope;

  async function ask(method: string, params: Record<string, unknown>) {
    const { message } = await rpc20260728(server.handler, method, params, { headers: callers.headersOf('ada') });
    expect(message.error).toBeUndefined();
    return message.result ?? {};
  }

  beforeAll(async () => {
    // The timeout of a health check would outlast the test
    jest.spyOn(HealthChecker.prototype, 'start').mockReturnValue(undefined);
    await new Promise<void>((resolve) => crm.listen(0, '127.0.0.1', resolve));
    callers = await createTestCallers(['ada']);
    host = await startWebhookHost();
  });

  afterEach(async () => {
    await mcpClientServiceOf(scope()).dispose();
    await disposeServers([server]);
    host.received.length = 0;
  });

  afterAll(async () => {
    await host.close();
    crm.closeAllConnections();
    await new Promise<void>((resolve) => crm.close(() => resolve()));
    jest.restoreAllMocks();
  });

  const bearer = (value: string) => ({ type: 'bearer' as const, value });

  it.each<[string, RemoteAuthConfig, string]>([
    ["the server's own credentials", { mode: 'static', credentials: bearer('of-the-server') }, 'of-the-server'],
    ['a key mapped from the subject', { mode: 'mapped', mapper: (info) => bearer(`of-${info?.clientId}`) }, 'of-ada'],
  ])('calls a remote that is sent %s, and delivers', async (_label, remoteAuth, credentials) => {
    server = await createTestFetchServer({
      info: { name: 'notes', version: '1.0.0' },
      apps: [
        NotesApp,
        App.remote(`http://127.0.0.1:${(crm.address() as AddressInfo).port}/mcp`, { name: 'crm', remoteAuth }),
      ],
      auth: callers.auth,
      logging: { level: LogLevel.Off },
      events: { webhook: { unsafeAllowLocalCallbacks: true, allowedCallbacks: [host.urlOf('')] } },
    });
    const delivery = { mode: 'webhook', url: host.urlOf('ada'), secret: generateStandardWebhookSecret() };
    const { id } = await ask('events/subscribe', { name: 'note.shared', delivery });
    // The next publish checks the access again
    await (scope().events?.subscriptions as EventSubscriptions).store.update(String(id), { lastAuthorizedAt: 0 });
    calls.length = 0;

    const { structuredContent } = await ask('tools/call', { name: 'post_note', arguments: {} });
    await host.holds(1);

    expect(structuredContent).toEqual({ matched: 1 });
    expect(calls).toEqual([`Bearer ${credentials}`]);
  });
});
