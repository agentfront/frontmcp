/**
 * `singleFlight` (#1628, on by default since #1643): concurrent identical cache misses run the tool once, in one process
 * and across instances on one Redis; `singleFlight: false` runs each miss.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { App, FrontMcpInstance, LogLevel, Tool, ToolContext, type DirectMcpServer } from '@frontmcp/sdk';

import { CachePluginConfigurationError } from '../cache.errors';
import CachePlugin from '../cache.plugin';
import type { CachePluginOptions } from '../cache.types';
import { createFakeRedis } from './fixtures/fake-redis.fixture';

jest.mock('ioredis', () => jest.fn().mockImplementation(() => ({ on: jest.fn() })));

let executions = 0;
let release: () => void = () => undefined;
let gate: Promise<void> = Promise.resolve();
let failNext = false;

function closeGate(): void {
  gate = new Promise((open) => (release = open));
}

@Tool({ name: 'get_report', description: 'A slow report', inputSchema: { id: z.string() }, cache: true })
class GetReportTool extends ToolContext {
  async execute(input: { id: string }) {
    executions += 1;
    const execution = executions;
    await gate;
    if (failNext) {
      failNext = false;
      throw new Error('report service down');
    }
    return { id: input.id, execution };
  }
}

function serverWith(options: CachePluginOptions): Promise<DirectMcpServer> {
  @App({ id: 'reports', name: 'Reports', plugins: [CachePlugin.init(options)], tools: [GetReportTool] })
  class ReportsApp {}
  return FrontMcpInstance.createDirect({
    info: { name: 'cache-single-flight', version: '1.0.0' },
    apps: [ReportsApp],
    logging: { level: LogLevel.Off },
  });
}

const authContext = { sessionId: 'session-alice', user: { sub: 'alice' } };

async function report(server: DirectMcpServer, id = '1') {
  try {
    const result = await server.callTool('get_report', { id }, { authContext });
    return result.isError ? 'error' : result.structuredContent;
  } catch {
    return 'error';
  }
}

async function whenExecuted(count: number): Promise<void> {
  while (executions < count) await new Promise((settle) => setTimeout(settle, 5));
}

describe('CachePlugin singleFlight (#1628)', () => {
  const servers: DirectMcpServer[] = [];

  async function start(options: CachePluginOptions): Promise<DirectMcpServer> {
    const server = await serverWith(options);
    servers.push(server);
    return server;
  }

  beforeEach(() => {
    executions = 0;
    failNext = false;
    closeGate();
  });

  afterEach(async () => {
    release();
    await Promise.all(servers.splice(0).map((server) => server.dispose()));
  });

  it('runs concurrent identical misses once by default', async () => {
    const server = await start({ type: 'memory' });

    const calls = [report(server), report(server), report(server)];
    await whenExecuted(1);
    release();

    await expect(Promise.all(calls)).resolves.toEqual([
      { id: '1', execution: 1 },
      { id: '1', execution: 1 },
      { id: '1', execution: 1 },
    ]);
    expect(executions).toBe(1);
  });

  it('runs every concurrent identical miss with singleFlight: false', async () => {
    const server = await start({ type: 'memory', singleFlight: false });

    const calls = [report(server), report(server), report(server)];
    await whenExecuted(3);
    release();
    await Promise.all(calls);

    expect(executions).toBe(3);
  });

  it('runs concurrent identical misses once, and answers every call with that result', async () => {
    const server = await start({ type: 'memory', singleFlight: true });

    const calls = [report(server), report(server), report(server)];
    await whenExecuted(1);
    release();

    await expect(Promise.all(calls)).resolves.toEqual([
      { id: '1', execution: 1 },
      { id: '1', execution: 1 },
      { id: '1', execution: 1 },
    ]);
    expect(executions).toBe(1);
  });

  it('runs calls with other arguments on their own', async () => {
    const server = await start({ type: 'memory', singleFlight: true });

    const calls = [report(server, '1'), report(server, '2')];
    await whenExecuted(2);
    release();
    await Promise.all(calls);

    expect(executions).toBe(2);
  });

  it('lets the waiting calls run the tool when the first one fails', async () => {
    const server = await start({ type: 'memory', singleFlight: true });
    failNext = true;

    const calls = [report(server), report(server)];
    await whenExecuted(1);
    release();

    await expect(Promise.all(calls)).resolves.toEqual(['error', { id: '1', execution: 2 }]);
  });

  it('runs the tool for a call that waited longer than waitMs', async () => {
    const server = await start({ type: 'memory', singleFlight: { waitMs: 20 } });

    const calls = [report(server), report(server)];
    await whenExecuted(2);
    release();
    await Promise.all(calls);

    expect(executions).toBe(2);
  });

  it('runs one miss across instances that share a Redis', async () => {
    const redis = createFakeRedis();
    const first = await start({ type: 'redis-client', client: redis, singleFlight: true });
    const second = await start({ type: 'redis-client', client: redis, singleFlight: true });

    const leading = report(first);
    await whenExecuted(1);
    const waiting = [report(second), report(second)];
    await new Promise((settle) => setTimeout(settle, 30));
    release();

    await expect(Promise.all([leading, ...waiting])).resolves.toEqual([
      { id: '1', execution: 1 },
      { id: '1', execution: 1 },
      { id: '1', execution: 1 },
    ]);
    expect([...redis.strings.keys()].some((key) => key.startsWith('lock:'))).toBe(false);
  });

  it('lets a call on another instance run the tool once the lock is released without a result', async () => {
    const redis = createFakeRedis();
    const first = await start({ type: 'redis-client', client: redis, singleFlight: true });
    const second = await start({ type: 'redis-client', client: redis, singleFlight: true });
    failNext = true;

    const leading = report(first);
    await whenExecuted(1);
    const waiting = report(second);
    await new Promise((settle) => setTimeout(settle, 30));
    release();

    await expect(Promise.all([leading, waiting])).resolves.toEqual(['error', { id: '1', execution: 2 }]);
  });

  it('stops reading the shared store after waitMs', async () => {
    const redis = createFakeRedis();
    const first = await start({ type: 'redis-client', client: redis, singleFlight: { waitMs: 120 } });
    const second = await start({ type: 'redis-client', client: redis, singleFlight: { waitMs: 120 } });

    const leading = report(first);
    await whenExecuted(1);
    const waiting = report(second);
    await whenExecuted(2);
    release();
    await Promise.all([leading, waiting]);

    expect(executions).toBe(2);
  });

  it.each([0, -1, 1.5])('refuses waitMs %p', (waitMs) => {
    expect(() => new CachePlugin({ type: 'memory', singleFlight: { waitMs } })).toThrow(CachePluginConfigurationError);
  });
});
