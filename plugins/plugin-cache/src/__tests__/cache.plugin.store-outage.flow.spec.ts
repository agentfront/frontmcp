/**
 * A store that fails costs a call its cache and never its answer: the tool runs, a call that ran keeps its result, and
 * the log says so once per outage, and once a minute at most.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import {
  App,
  FrontMcpInstance,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  type DirectMcpServer,
  type LogRecord,
} from '@frontmcp/sdk';

import CachePlugin from '../cache.plugin';
import type { CachePluginOptions } from '../cache.types';
import CacheRedisProvider from '../providers/cache-redis.provider';
import { createFakeRedis } from './fixtures/fake-redis.fixture';

jest.mock('ioredis', () => jest.fn().mockImplementation(() => ({ on: jest.fn() })));

let executions = 0;
let warnings: LogRecord[] = [];

@Tool({ name: 'get_report', description: 'A report', inputSchema: { id: z.string() }, cache: true })
class GetReportTool extends ToolContext {
  async execute(input: { id: string }) {
    executions += 1;
    const execution = executions;
    await new Promise((settle) => setTimeout(settle, 20));
    return { id: input.id, execution };
  }
}

@Tool({
  name: 'get_rates',
  description: 'Rates, kept while they are read',
  inputSchema: {},
  cache: { ttl: 60, slideWindow: true },
})
class GetRatesTool extends ToolContext {
  async execute() {
    executions += 1;
    return { execution: executions };
  }
}

/** Its answer has `version: 2`, so an entry of an older version is not served. */
@Tool({
  name: 'get_plan',
  description: 'A plan',
  inputSchema: {},
  outputSchema: { version: z.literal(2) },
  cache: true,
})
class GetPlanTool extends ToolContext {
  async execute() {
    executions += 1;
    return { version: 2 as const };
  }
}

/** Its app names what it makes stale; its own result is never cached. */
@Tool({
  name: 'update_report',
  description: 'Changes a report',
  inputSchema: { id: z.string() },
  cache: { invalidates: ['get_report'] },
})
class UpdateReportTool extends ToolContext {
  async execute(input: { id: string }) {
    return { updated: input.id };
  }
}

@LogTransport({ name: 'StoreOutageWarnings', description: 'Keeps the warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn && record.message.startsWith('CachePlugin')) warnings.push(record);
  }
}

type FakeRedis = ReturnType<typeof createFakeRedis>;

function serverWith(options: CachePluginOptions, tools: unknown[] = []): Promise<DirectMcpServer> {
  @App({
    id: 'reports',
    name: 'Reports',
    plugins: [CachePlugin.init({ singleFlight: true, ...options })],
    tools: [GetReportTool, GetRatesTool, GetPlanTool, ...(tools as [])],
  })
  class ReportsApp {}
  return FrontMcpInstance.createDirect({
    info: { name: 'cache-store-outage', version: '1.0.0' },
    apps: [ReportsApp],
    logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
  });
}

const authContext = { sessionId: 'session-alice', user: { sub: 'alice' } };

/** What the caller gets: the structured content, or the error text. */
async function call(server: DirectMcpServer, name: string, args: Record<string, unknown> = {}) {
  const result = await server.callTool(name, args, { authContext });
  return result.isError ? { error: JSON.stringify(result.content) } : result.structuredContent;
}

const down = async () => {
  throw new Error('store unreachable');
};

/** Make the given commands reject; returns how to make them work again. */
function breakStore(redis: FakeRedis, ...commands: Array<Exclude<keyof FakeRedis, 'strings'>>): () => void {
  const working = commands.map((command) => [command, redis[command].getMockImplementation()] as const);
  for (const command of commands) redis[command].mockImplementation(down as never);
  return () => {
    for (const [command, implementation] of working) redis[command].mockImplementation(implementation as never);
  };
}

const realNow = Date.now.bind(Date);

/** Let the clock run ahead. `jest.restoreAllMocks()` sets it back. */
function passTime(ms: number): void {
  const ahead = Date.now() - realNow() + ms;
  jest.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead);
}

const ALL_COMMANDS = ['get', 'mget', 'set', 'del', 'exists', 'eval'] as const;

const READ_WARNING = 'CachePlugin cannot read its store';
const GENERATIONS_WARNING = 'CachePlugin cannot read from its store whether entries were invalidated';
const WRITE_WARNING = 'CachePlugin cannot write to its store';
const SHARE_WARNING = 'CachePlugin cannot lock in its store';
const RENEWAL_WARNING = 'CachePlugin cannot invalidate the entries a write names';

/** The warnings so far, each cut at its first colon. */
const warned = () => warnings.map(({ message }) => message.split(':')[0]);

describe.each([
  ['invalidation off', { invalidation: false }, READ_WARNING],
  // The first command of a lookup then reads whether the entry was invalidated
  ['invalidation on', { invalidation: true }, GENERATIONS_WARNING],
])('CachePlugin when its store fails, %s', (_case, options, lookupWarning) => {
  let redis: FakeRedis;
  let server: DirectMcpServer;

  beforeEach(async () => {
    executions = 0;
    warnings = [];
    redis = createFakeRedis();
    server = await serverWith({ type: 'redis-client', client: redis as never, ...options });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await server.dispose();
  });

  it('runs the tool uncached while the store is down, warns once, and caches again once it answers', async () => {
    const recover = breakStore(redis, ...ALL_COMMANDS);

    await expect(call(server, 'get_report', { id: '1' })).resolves.toEqual({ id: '1', execution: 1 });
    await expect(call(server, 'get_report', { id: '1' })).resolves.toEqual({ id: '1', execution: 2 });
    await expect(call(server, 'get_rates')).resolves.toEqual({ execution: 3 });
    expect(warned()).toEqual([lookupWarning]);
    expect(warnings[0].args).toEqual([{ error: 'store unreachable' }]);

    recover();
    await expect(call(server, 'get_report', { id: '1' })).resolves.toEqual({ id: '1', execution: 4 });
    await expect(call(server, 'get_report', { id: '1' })).resolves.toEqual({ id: '1', execution: 4 });

    passTime(60_000);
    breakStore(redis, ...ALL_COMMANDS);
    await call(server, 'get_report', { id: '1' });
    expect(warned()).toEqual([lookupWarning, lookupWarning]);
  });

  it('warns once a minute at most about a store that fails now and then, also of an outage that began meanwhile', async () => {
    const lookup = options.invalidation ? 'mget' : 'get';
    for (let id = 0; id < 8; id++) {
      const recover = id % 2 === 0 ? breakStore(redis, lookup) : () => undefined;
      await call(server, 'get_report', { id: `${id}` });
      recover();
    }
    expect(executions).toBe(8);
    expect(warned()).toEqual([lookupWarning]);

    breakStore(redis, lookup);
    await call(server, 'get_report', { id: 'down' });
    expect(warned()).toEqual([lookupWarning]);
    passTime(60_000);
    await call(server, 'get_report', { id: 'down' });
    await call(server, 'get_report', { id: 'down' });
    expect(warned()).toEqual([lookupWarning, lookupWarning]);
  });

  it('warns once when the store refuses to read entries and answers everything else', async () => {
    breakStore(redis, 'get');

    for (let id = 0; id < 4; id++) await call(server, 'get_report', { id: `${id}` });

    expect(executions).toBe(4);
    expect(warned()).toEqual([READ_WARNING]);
  });

  it('writes nothing for a call whose lookup failed, so a store that is down is not waited for twice', async () => {
    const [read] = options.invalidation ? (['mget'] as const) : (['get'] as const);
    breakStore(redis, read);

    await expect(call(server, 'get_report', { id: '1' })).resolves.toEqual({ id: '1', execution: 1 });

    expect(redis.set).not.toHaveBeenCalled();
    expect(redis.strings.size).toBe(0);
  });

  it('keeps the result of a tool that ran when the store does not take it, and warns once', async () => {
    const setValue = redis.set.getMockImplementation();
    redis.set.mockImplementation(async (key: string, value: string, ...args: unknown[]) =>
      key.startsWith('lock:') ? (setValue?.(key, value, ...args) as never) : down(),
    );

    await expect(call(server, 'get_report', { id: 'A' })).resolves.toEqual({ id: 'A', execution: 1 });
    await expect(call(server, 'get_report', { id: 'B' })).resolves.toEqual({ id: 'B', execution: 2 });

    expect(executions).toBe(2);
    expect(warned()).toEqual([WRITE_WARNING]);
    expect([...redis.strings.keys()]).toEqual([]);
  });

  it('answers with an entry whose lifetime the store does not renew', async () => {
    await expect(call(server, 'get_rates')).resolves.toEqual({ execution: 1 });
    breakStore(redis, 'set');

    await expect(call(server, 'get_rates')).resolves.toEqual({ execution: 1 });
    expect(warned()).toEqual([WRITE_WARNING]);
  });

  it('runs the tool when the store does not drop an entry that no longer fits its output schema', async () => {
    await call(server, 'get_plan');
    for (const key of redis.strings.keys()) redis.strings.set(key, JSON.stringify({ version: 1 }));
    breakStore(redis, 'del');

    await expect(call(server, 'get_plan')).resolves.toEqual({ version: 2 });
    expect(executions).toBe(2);
    expect(warned()).toEqual([WRITE_WARNING]);

    await expect(call(server, 'get_plan')).resolves.toEqual({ version: 2 });
    expect(executions).toBe(2);
  });

  it('runs the tool for each identical call when the store gives no lock', async () => {
    const setValue = redis.set.getMockImplementation();
    redis.set.mockImplementation(async (key: string, value: string, ...args: unknown[]) =>
      key.startsWith('lock:') ? down() : (setValue?.(key, value, ...args) as never),
    );

    const answers = await Promise.all([
      call(server, 'get_report', { id: '1' }),
      call(server, 'get_report', { id: '1' }),
    ]);

    expect(answers).toEqual([
      { id: '1', execution: 1 },
      { id: '1', execution: 2 },
    ]);
    expect(warned()).toEqual([SHARE_WARNING]);
  });

  it('runs the tool for every call that waits for another instance when the store stops answering', async () => {
    const other = await serverWith({ type: 'redis-client', client: redis as never, ...options });
    try {
      const leading = call(other, 'get_report', { id: '1' });
      while (executions < 1) await new Promise((settle) => setTimeout(settle, 1));
      const waiting = [call(server, 'get_report', { id: '1' }), call(server, 'get_report', { id: '1' })];
      while (!redis.set.mock.calls.filter(([key]) => key.startsWith('lock:'))[1]) {
        await new Promise((settle) => setTimeout(settle, 1));
      }
      breakStore(redis, ...ALL_COMMANDS);

      const answers = await Promise.all([leading, ...waiting]);

      expect(answers).toEqual([1, 2, 3].map((execution) => ({ id: '1', execution })));
    } finally {
      await other.dispose();
    }
  });
});

describe('CachePlugin when its store fails while it stores a result, with invalidation on', () => {
  let redis: FakeRedis;
  let server: DirectMcpServer;

  beforeEach(async () => {
    executions = 0;
    warnings = [];
    redis = createFakeRedis();
    server = await serverWith({ type: 'redis-client', client: redis as never, invalidation: true });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await server.dispose();
  });

  it.each([
    ['drops the entry', false],
    ['leaves an entry it cannot drop', true],
  ])('keeps the result, and %s, when it cannot read whether an invalidation came', async (_case, delFails) => {
    // The lookup reads the generations once, and storing the result reads them again
    const readGenerations = redis.mget.getMockImplementation();
    redis.mget.mockImplementationOnce(readGenerations as never).mockImplementation(down as never);
    if (delFails) breakStore(redis, 'del');

    await expect(call(server, 'get_report', { id: 'A' })).resolves.toEqual({ id: 'A', execution: 1 });

    expect(executions).toBe(1);
    expect(redis.strings.size).toBe(delFails ? 1 : 0);
    expect(warned()).toEqual([WRITE_WARNING]);
  });
});

describe('CachePlugin when its store does not take an invalidation', () => {
  let redis: FakeRedis;
  let server: DirectMcpServer;
  /** The tries to renew the generations a write names. */
  let renewals: jest.SpyInstance;

  beforeEach(async () => {
    executions = 0;
    warnings = [];
    redis = createFakeRedis();
    server = await serverWith({ type: 'redis-client', client: redis as never, invalidation: true }, [UpdateReportTool]);
    renewals = jest.spyOn(CacheRedisProvider.prototype, 'renewGenerations');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await server.dispose();
  });

  it('tries again on one lookup, pauses, and serves no entry of before the write until the store took it', async () => {
    await expect(call(server, 'get_report', { id: '1' })).resolves.toEqual({ id: '1', execution: 1 });
    const recover = breakStore(redis, 'set');
    await expect(call(server, 'update_report', { id: '1' })).resolves.toEqual({ updated: '1' });
    renewals.mockClear();

    const answers = [await call(server, 'get_report', { id: '1' })];
    for (let time = 0; time < 2; time++) {
      answers.push(...(await Promise.all([1, 2].map(() => call(server, 'get_report', { id: '1' })))));
    }
    expect(answers.map((answer) => (answer as { execution: number }).execution).sort()).toEqual([2, 3, 4, 5, 6]);
    expect(renewals).toHaveBeenCalledTimes(1);

    recover();
    await expect(call(server, 'get_report', { id: '1' })).resolves.toEqual({ id: '1', execution: 7 });
    expect(renewals).toHaveBeenCalledTimes(1);

    passTime(5_000);
    await expect(call(server, 'get_report', { id: '1' })).resolves.toEqual({ id: '1', execution: 8 });
    await expect(call(server, 'get_report', { id: '1' })).resolves.toEqual({ id: '1', execution: 8 });
    expect(renewals).toHaveBeenCalledTimes(2);
    expect(warned()).toEqual([RENEWAL_WARNING]);
  });

  it('lets one of the lookups that run together try, and the others run their tools', async () => {
    breakStore(redis, 'set');
    await call(server, 'update_report', { id: '1' });
    renewals.mockClear();

    await Promise.all([1, 2, 3].map(() => call(server, 'get_report', { id: '1' })));

    expect(executions).toBe(3);
    expect(renewals).toHaveBeenCalledTimes(1);
  });

  it('asks the store nothing more for a call whose try failed', async () => {
    breakStore(redis, 'set');
    await call(server, 'update_report', { id: '1' });
    redis.mget.mockClear();
    redis.get.mockClear();

    await expect(call(server, 'get_rates')).resolves.toEqual({ execution: 1 });
    expect(redis.mget).not.toHaveBeenCalled();
    expect(redis.get).not.toHaveBeenCalled();

    // An entry the write doesn't name is read while the renewal pauses
    await expect(call(server, 'get_rates')).resolves.toEqual({ execution: 2 });
    expect(redis.mget).toHaveBeenCalled();
  });

  it.each([
    ['three times when the store refuses it at once', 0, 3],
    ['once when the store takes long to fail', 1_000, 1],
  ])('tries for a write %s', async (_case, failsAfterMs, tries) => {
    renewals.mockImplementation(async () => {
      passTime(failsAfterMs);
      await down();
    });

    await expect(call(server, 'update_report', { id: '1' })).resolves.toEqual({ updated: '1' });

    expect(renewals).toHaveBeenCalledTimes(tries);
    expect(warned()).toEqual([RENEWAL_WARNING]);
  });
});
