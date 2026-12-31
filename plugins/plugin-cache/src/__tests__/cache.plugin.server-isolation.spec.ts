/**
 * Every server keeps its own memory cache, even when several servers in one process are built from
 * the same app and plugin record (#647).
 *
 * The memory store was created once, when the plugin module or `CachePlugin.init()` ran, so every
 * server shared it; and a plugin record reused by two servers resolved its store from whichever
 * server registered last.
 */
import 'reflect-metadata';

import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { App, FrontMcpInstance, LogLevel, Tool, ToolContext, type DirectMcpServer } from '@frontmcp/sdk';
import { mkdtemp, rm } from '@frontmcp/utils';

import CachePlugin from '../cache.plugin';

jest.mock('ioredis', () => jest.fn().mockImplementation(() => ({ on: jest.fn() })));

let executions: string[] = [];

@Tool({ name: 'get_quote', description: 'Returns a quote', inputSchema: {}, cache: true })
class GetQuoteTool extends ToolContext {
  async execute() {
    executions.push('get_quote');
    return { quote: 'hello' };
  }
}

@App({ id: 'quotes', name: 'Quotes', plugins: [CachePlugin.init({ type: 'memory' })], tools: [GetQuoteTool] })
class QuotesApp {}

@App({ id: 'quotes', name: 'Quotes', plugins: [CachePlugin], tools: [GetQuoteTool] })
class DefaultStoreQuotesApp {}

const CALLER = { authContext: { sessionId: 'session-quotes', user: { sub: 'alice' } } };

async function buildServer(app: typeof QuotesApp): Promise<DirectMcpServer> {
  return FrontMcpInstance.createDirect({
    info: { name: 'cache-server-isolation', version: '1.0.0' },
    apps: [app],
    logging: { level: LogLevel.Off },
  });
}

describe.each([
  ['CachePlugin.init({ type: "memory" })', QuotesApp],
  ['the default memory store of CachePlugin', DefaultStoreQuotesApp],
])('CachePlugin — one memory cache per server, with %s (#647)', (_label, app) => {
  let first: DirectMcpServer;
  let second: DirectMcpServer;

  beforeEach(async () => {
    executions = [];
    first = await buildServer(app);
    second = await buildServer(app);
  });

  afterEach(async () => {
    await first.dispose();
    await second.dispose();
  });

  it('does not serve one server the entry another server cached', async () => {
    await first.callTool('get_quote', {}, CALLER);
    const fromSecond = await second.callTool('get_quote', {}, CALLER);

    expect({ executions, cache: fromSecond._meta?.['cache'] }).toEqual({
      executions: ['get_quote', 'get_quote'],
      cache: undefined,
    });
  });

  it('still serves each server its own entries', async () => {
    await first.callTool('get_quote', {}, CALLER);
    await second.callTool('get_quote', {}, CALLER);
    const fromFirst = await first.callTool('get_quote', {}, CALLER);
    const fromSecond = await second.callTool('get_quote', {}, CALLER);

    expect({
      executions: executions.length,
      first: fromFirst._meta?.['cache'],
      second: fromSecond._meta?.['cache'],
    }).toEqual({ executions: 2, first: 'hit', second: 'hit' });
  });
});

describe('CachePlugin — servers on one store', () => {
  const servers: DirectMcpServer[] = [];
  let directory: string;

  async function serve(name: string): Promise<DirectMcpServer> {
    const storage = { type: 'sqlite' as const, sqlite: { path: join(directory, 'cache.sqlite') } };

    @App({
      id: 'quotes',
      name: 'Quotes',
      plugins: [CachePlugin.init({ type: 'storage', storage })],
      tools: [GetQuoteTool],
    })
    class SharedStoreQuotesApp {}

    const server = await FrontMcpInstance.createDirect({
      info: { name, version: '1.0.0' },
      apps: [SharedStoreQuotesApp],
      logging: { level: LogLevel.Off },
    });
    servers.push(server);
    return server;
  }

  beforeAll(async () => {
    executions = [];
    directory = await mkdtemp(join(tmpdir(), 'cache-servers-'));
  });

  afterAll(async () => {
    for (const server of servers) await server.dispose();
    await rm(directory, { recursive: true, force: true });
  });

  it('serves an entry on each instance of the server that cached it, and on no other server', async () => {
    await (await serve('desk')).callTool('get_quote', {}, CALLER);
    await (await serve('desk')).callTool('get_quote', {}, CALLER);
    expect(executions).toHaveLength(1);

    await (await serve('support')).callTool('get_quote', {}, CALLER);
    expect(executions).toHaveLength(2);
  });
});
