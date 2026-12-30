/**
 * Deleting cache entries before they expire (#1628): `this.cache.invalidate()` from a tool or a resource, `tags`, and
 * a write tool's `invalidates`, on the memory store and on a Redis that two server instances share.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import {
  App,
  FrontMcpInstance,
  LogLevel,
  Resource,
  ResourceContext,
  Tool,
  ToolContext,
  type CallToolResult,
  type DirectAuthContext,
  type DirectMcpServer,
  type ReadResourceResult,
} from '@frontmcp/sdk';

import { CachePluginConfigurationError } from '../cache.errors';
import CachePlugin from '../cache.plugin';
import type { CacheInvalidation, CachePluginOptions } from '../cache.types';
import CacheMemoryProvider from '../providers/cache-memory.provider';
import { createFakeRedis } from './fixtures/fake-redis.fixture';

jest.mock('ioredis', () => jest.fn().mockImplementation(() => ({ on: jest.fn() })));
jest.mock('@vercel/kv', () => ({ kv: {}, createClient: jest.fn() }));

let executions = 0;

@Tool({
  name: 'get_customer',
  description: 'Reads a customer',
  inputSchema: { id: z.string() },
  cache: { ttl: 300, tags: (input: { id: string }) => [`customer:${input.id}`] },
})
class GetCustomerTool extends ToolContext {
  async execute(input: { id: string }) {
    executions += 1;
    return { id: input.id, execution: executions };
  }
}

@Tool({
  name: 'list_page',
  description: 'Reads a page, ten rows unless told otherwise',
  inputSchema: { id: z.string(), limit: z.number().default(10) },
  cache: true,
})
class ListPageTool extends ToolContext {
  async execute(input: { id: string; limit: number }) {
    executions += 1;
    return { id: input.id, limit: input.limit, execution: executions };
  }
}

@Tool({
  name: 'rename_page',
  description: 'Changes a page, naming a target its tool does not take',
  inputSchema: {},
  cache: { invalidates: [{ tool: 'list_page', input: { id: 1 } }] },
})
class RenamePageTool extends ToolContext {
  async execute() {
    executions += 1;
    return { renamed: true };
  }
}

@Tool({
  name: 'reset_balance',
  description: 'Changes the balance',
  inputSchema: {},
  cache: { invalidates: ['get_balance'] },
})
class ResetBalanceTool extends ToolContext {
  async execute() {
    return { reset: true };
  }
}

let releaseBalance: () => void = () => undefined;
let holdBalance = false;
let balanceStarted: () => void = () => undefined;

@Tool({ name: 'get_balance', description: 'Reads a balance slowly', inputSchema: {}, cache: true })
class GetBalanceTool extends ToolContext {
  async execute() {
    executions += 1;
    const execution = executions;
    balanceStarted();
    if (holdBalance) await new Promise<void>((open) => (releaseBalance = open));
    return { execution };
  }
}

@Tool({ name: 'list_customers', description: 'Lists customers', inputSchema: {}, cache: { tags: ['customers'] } })
class ListCustomersTool extends ToolContext {
  async execute() {
    executions += 1;
    return { execution: executions };
  }
}

@Tool({
  name: 'update_customer',
  description: 'Changes a customer',
  inputSchema: { id: z.string(), fail: z.boolean().optional() },
  cache: {
    invalidates: (input: { id: string }) => [{ tool: 'get_customer', input: { id: input.id } }, 'list_customers'],
  },
})
class UpdateCustomerTool extends ToolContext {
  async execute(input: { id: string; fail?: boolean }): Promise<CallToolResult> {
    executions += 1;
    if (input.fail) return { content: [{ type: 'text', text: 'not saved' }], isError: true };
    return { content: [{ type: 'text', text: `saved ${input.id} (${executions})` }] };
  }
}

@Tool({ name: 'archive_all', description: 'Archives', inputSchema: {}, cache: { invalidates: [{ tag: 'customers' }] } })
class ArchiveAllTool extends ToolContext {
  async execute() {
    return { archived: true };
  }
}

@Tool({
  name: 'forget',
  description: 'Invalidates the targets it is given',
  inputSchema: { targets: z.array(z.any()) },
})
class ForgetTool extends ToolContext {
  async execute(input: { targets: CacheInvalidation[] }) {
    await this.cache.invalidate(input.targets);
    return { forgotten: input.targets.length };
  }
}

@Resource({ name: 'reset', uri: 'customers://reset', mimeType: 'text/plain' })
class ResetResource extends ResourceContext {
  async execute(): Promise<ReadResourceResult> {
    await this.cache.invalidate('get_customer');
    return { contents: [{ uri: 'customers://reset', text: 'reset' }] };
  }
}

const tools = [
  GetCustomerTool,
  GetBalanceTool,
  ListPageTool,
  RenamePageTool,
  ResetBalanceTool,
  ListCustomersTool,
  UpdateCustomerTool,
  ArchiveAllTool,
  ForgetTool,
];

function serverWith(options: CachePluginOptions): Promise<DirectMcpServer> {
  @App({
    id: 'crm',
    name: 'CRM',
    plugins: [CachePlugin.init({ invalidation: true, ...options })],
    tools,
    resources: [ResetResource],
  })
  class CrmApp {}
  return FrontMcpInstance.createDirect({
    info: { name: 'cache-invalidation', version: '1.0.0' },
    apps: [CrmApp],
    logging: { level: LogLevel.Off },
  });
}

function caller(sub: string): DirectAuthContext {
  return { sessionId: `session-${sub}`, user: { sub } };
}

const alice = caller('alice');
const bob = caller('bob');

async function call(server: DirectMcpServer, name: string, args: Record<string, unknown>, who = alice) {
  const result = await server.callTool(name, args, { authContext: who });
  return result.structuredContent as { execution?: number } | undefined;
}

/**
 * Run `during` while a get_balance call is held inside its tool, then let the call finish. The call is released and
 * settled whatever happens, so a failing step never leaves it waiting.
 */
async function whileBalanceRuns(server: DirectMcpServer, during: () => Promise<unknown>): Promise<void> {
  holdBalance = true;
  const started = new Promise<void>((settle) => (balanceStarted = settle));
  const running = call(server, 'get_balance', {});
  try {
    await Promise.race([started, running]);
    await during();
  } finally {
    holdBalance = false;
    releaseBalance();
    balanceStarted = () => undefined;
    await running.catch(() => undefined);
  }
  await running;
}

/** The CachePluginConfigurationError a call failed with, the error itself or the one it wraps. */
async function configurationErrorOf(work: Promise<unknown>): Promise<Error> {
  const failure = await work.then(
    () => undefined,
    (error: unknown) => error,
  );
  const wrapped = failure as { originalError?: unknown; cause?: unknown } | undefined;
  const error = [failure, wrapped?.originalError, wrapped?.cause].find(
    (candidate) => candidate instanceof CachePluginConfigurationError,
  );
  expect(error).toBeInstanceOf(CachePluginConfigurationError);
  return error as Error;
}

describe.each<[string, () => CachePluginOptions]>([
  ['memory', () => ({ type: 'memory' })],
  ['redis', () => ({ type: 'redis-client', client: createFakeRedis() })],
])('CachePlugin invalidation on the %s store (#1628)', (_store, options) => {
  let server: DirectMcpServer;

  beforeEach(async () => {
    executions = 0;
    server = await serverWith(options());
  });

  afterEach(async () => {
    await server.dispose();
  });

  it('keeps serving an entry nothing invalidated', async () => {
    await call(server, 'get_customer', { id: '1' });

    await expect(call(server, 'get_customer', { id: '1' })).resolves.toMatchObject({ execution: 1 });
  });

  it('deletes the entries of one tool and arguments, for every caller, leaving other arguments', async () => {
    await call(server, 'get_customer', { id: '1' });
    await call(server, 'get_customer', { id: '1' }, bob);
    await call(server, 'get_customer', { id: '2' });

    await call(server, 'forget', { targets: [{ tool: 'get_customer', input: { id: '1' } }] });

    await expect(call(server, 'get_customer', { id: '1' })).resolves.toMatchObject({ execution: 4 });
    await expect(call(server, 'get_customer', { id: '1' }, bob)).resolves.toMatchObject({ execution: 5 });
    await expect(call(server, 'get_customer', { id: '2' })).resolves.toMatchObject({ execution: 3 });
  });

  it('deletes every entry of a tool named alone', async () => {
    await call(server, 'get_customer', { id: '1' });
    await call(server, 'list_customers', {});

    await call(server, 'forget', { targets: ['get_customer'] });

    await expect(call(server, 'get_customer', { id: '1' })).resolves.toMatchObject({ execution: 3 });
    await expect(call(server, 'list_customers', {})).resolves.toMatchObject({ execution: 2 });
  });

  it('deletes the entries filed under a tag computed from the input', async () => {
    await call(server, 'get_customer', { id: '1' });
    await call(server, 'get_customer', { id: '2' });

    await call(server, 'forget', { targets: [{ tag: 'customer:2' }] });

    await expect(call(server, 'get_customer', { id: '1' })).resolves.toMatchObject({ execution: 1 });
    await expect(call(server, 'get_customer', { id: '2' })).resolves.toMatchObject({ execution: 3 });
  });

  it("deletes only the current caller's entries", async () => {
    await call(server, 'get_customer', { id: '1' });
    await call(server, 'get_customer', { id: '1' }, bob);

    await call(server, 'forget', { targets: [{ caller: 'current' }] }, bob);

    await expect(call(server, 'get_customer', { id: '1' })).resolves.toMatchObject({ execution: 1 });
    await expect(call(server, 'get_customer', { id: '1' }, bob)).resolves.toMatchObject({ execution: 3 });
  });

  it("applies a write tool's invalidates after it succeeds, and never caches the write tool", async () => {
    await call(server, 'get_customer', { id: '1' });
    await call(server, 'get_customer', { id: '2' });
    await call(server, 'list_customers', {});

    const first = await server.callTool('update_customer', { id: '1' }, { authContext: alice });
    const second = await server.callTool('update_customer', { id: '1' }, { authContext: alice });

    expect(first.content).not.toEqual(second.content);
    await expect(call(server, 'get_customer', { id: '1' })).resolves.toMatchObject({ execution: 6 });
    await expect(call(server, 'get_customer', { id: '2' })).resolves.toMatchObject({ execution: 2 });
    await expect(call(server, 'list_customers', {})).resolves.toMatchObject({ execution: 7 });
  });

  it('leaves the entries when the write tool reports a failure', async () => {
    await call(server, 'get_customer', { id: '1' });

    await server.callTool('update_customer', { id: '1', fail: true }, { authContext: alice });

    await expect(call(server, 'get_customer', { id: '1' })).resolves.toMatchObject({ execution: 1 });
  });

  it('applies an invalidates list given as is', async () => {
    await call(server, 'list_customers', {});

    await call(server, 'archive_all', {});

    await expect(call(server, 'list_customers', {})).resolves.toMatchObject({ execution: 2 });
  });

  it('does not store what a call computed before an invalidation that came while it ran', async () => {
    await whileBalanceRuns(server, () => call(server, 'forget', { targets: ['get_balance'] }));

    await expect(call(server, 'get_balance', {})).resolves.toMatchObject({ execution: 2 });
  });

  it('reaches an entry whose input the tool completed with a default, from the input as a caller writes it', async () => {
    await call(server, 'list_page', { id: '1' });

    await call(server, 'forget', { targets: [{ tool: 'list_page', input: { id: '1' } }] });

    await expect(call(server, 'list_page', { id: '1' })).resolves.toMatchObject({ limit: 10, execution: 2 });
  });

  it('refuses an input the tool does not take', async () => {
    const error = await configurationErrorOf(
      server.callTool('forget', { targets: [{ tool: 'list_page', input: { id: 1 } }] }, { authContext: alice }),
    );
    expect(error.message).toContain('list_page');
  });

  it('invalidates from a resource', async () => {
    await call(server, 'get_customer', { id: '1' });

    await server.readResource('customers://reset', { authContext: alice });

    await expect(call(server, 'get_customer', { id: '1' })).resolves.toMatchObject({ execution: 2 });
  });
});

describe('CachePlugin invalidation across instances on one Redis (#1628)', () => {
  it('drops on one instance the entry a write on another made stale', async () => {
    executions = 0;
    const redis = createFakeRedis();
    const reader = await serverWith({ type: 'redis-client', client: redis });
    const writer = await serverWith({ type: 'redis-client', client: redis });

    try {
      await call(reader, 'get_customer', { id: '1' });
      await expect(call(writer, 'get_customer', { id: '1' })).resolves.toMatchObject({ execution: 1 });

      await writer.callTool('update_customer', { id: '1' }, { authContext: alice });

      await expect(call(reader, 'get_customer', { id: '1' })).resolves.toMatchObject({ execution: 3 });
      expect([...redis.strings.keys()].some((key) => key.startsWith('generation:'))).toBe(true);
    } finally {
      await reader.dispose();
      await writer.dispose();
    }
  });
});

describe('CachePlugin invalidation of entries the plugin keeps in other ways (#1628)', () => {
  let slideExecutions = 0;

  @Tool({
    name: 'get_quote',
    description: 'Reads a quote',
    inputSchema: {},
    cache: { ttl: 60, slideWindow: true, tags: ['quotes'] },
  })
  class GetQuoteTool extends ToolContext {
    async execute() {
      slideExecutions += 1;
      return { execution: slideExecutions };
    }
  }

  async function serverOf(options: CachePluginOptions): Promise<DirectMcpServer> {
    @App({
      id: 'quotes',
      name: 'Quotes',
      plugins: [CachePlugin.init({ invalidation: true, ...options })],
      tools: [GetQuoteTool, ForgetTool],
    })
    class QuotesApp {}
    return FrontMcpInstance.createDirect({
      info: { name: 'cache-invalidation-kept', version: '1.0.0' },
      apps: [QuotesApp],
      logging: { level: LogLevel.Off },
    });
  }

  beforeEach(() => {
    slideExecutions = 0;
  });

  it('invalidates a sliding entry after a hit refreshed it', async () => {
    const server = await serverOf({ type: 'memory' });
    try {
      await call(server, 'get_quote', {});
      await call(server, 'get_quote', {});

      await call(server, 'forget', { targets: [{ tag: 'quotes' }] });

      await expect(call(server, 'get_quote', {})).resolves.toMatchObject({ execution: 2 });
    } finally {
      await server.dispose();
    }
  });

  it('files a shared entry under no caller, and still under its tool', async () => {
    const server = await serverOf({ type: 'memory', keyByIdentity: false });
    try {
      await call(server, 'get_quote', {});

      await call(server, 'forget', { targets: [{ caller: 'current' }] });
      await expect(call(server, 'get_quote', {}, bob)).resolves.toMatchObject({ execution: 1 });

      await call(server, 'forget', { targets: ['get_quote'] });
      await expect(call(server, 'get_quote', {}, bob)).resolves.toMatchObject({ execution: 2 });
    } finally {
      await server.dispose();
    }
  });
});

describe('CachePlugin invalidation of a tool that two apps have (#1628)', () => {
  @App({ id: 'shop', name: 'Shop', tools: [GetCustomerTool, ForgetTool] })
  class ShopApp {}

  let server: DirectMcpServer;

  beforeEach(async () => {
    executions = 0;
    @App({ id: 'crm', name: 'CRM', tools: [GetCustomerTool, ForgetTool] })
    class CrmOnlyApp {}
    server = await FrontMcpInstance.createDirect({
      info: { name: 'cache-invalidation-apps', version: '1.0.0' },
      apps: [CrmOnlyApp, ShopApp],
      plugins: [CachePlugin.init({ type: 'memory', invalidation: true })],
      logging: { level: LogLevel.Off },
    });
    await call(server, 'crm:get_customer', { id: '1' });
    await call(server, 'shop:get_customer', { id: '1' });
  });

  afterEach(async () => {
    await server.dispose();
  });

  it("invalidates only the calling app's tool for a tool name alone", async () => {
    await call(server, 'crm:forget', { targets: ['get_customer'] });

    await expect(call(server, 'crm:get_customer', { id: '1' })).resolves.toMatchObject({ execution: 3 });
    await expect(call(server, 'shop:get_customer', { id: '1' })).resolves.toMatchObject({ execution: 2 });
  });

  it('invalidates the tool of the app a target names', async () => {
    await call(server, 'crm:forget', { targets: [{ tool: 'get_customer', input: { id: '1' }, app: 'shop' }] });

    await expect(call(server, 'crm:get_customer', { id: '1' })).resolves.toMatchObject({ execution: 1 });
    await expect(call(server, 'shop:get_customer', { id: '1' })).resolves.toMatchObject({ execution: 3 });
  });

  it('invalidates the tool in every app with allApps', async () => {
    await call(server, 'crm:forget', { targets: [{ tool: 'get_customer', allApps: true }] });

    await expect(call(server, 'crm:get_customer', { id: '1' })).resolves.toMatchObject({ execution: 3 });
    await expect(call(server, 'shop:get_customer', { id: '1' })).resolves.toMatchObject({ execution: 4 });
  });
});

describe('CachePlugin with invalidation off (#1628)', () => {
  @Tool({ name: 'get_plain', description: 'Reads', inputSchema: {}, cache: true })
  class GetPlainTool extends ToolContext {
    async execute() {
      executions += 1;
      return { execution: executions };
    }
  }

  let server: DirectMcpServer;

  beforeEach(async () => {
    executions = 0;
    @App({
      id: 'plain',
      name: 'Plain',
      plugins: [CachePlugin.init({ type: 'memory' })],
      tools: [GetPlainTool, GetCustomerTool, UpdateCustomerTool, ForgetTool],
    })
    class PlainApp {}
    server = await FrontMcpInstance.createDirect({
      info: { name: 'cache-invalidation-off', version: '1.0.0' },
      apps: [PlainApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterEach(async () => {
    await server.dispose();
  });

  it('makes the same store calls as 1.15.0 for a lookup: one read, and one write on a miss', async () => {
    const readGenerations = jest.spyOn(CacheMemoryProvider.prototype, 'readGenerations');
    const getValue = jest.spyOn(CacheMemoryProvider.prototype, 'getValue');
    const setValue = jest.spyOn(CacheMemoryProvider.prototype, 'setValue');
    try {
      await call(server, 'get_plain', {});
      await call(server, 'get_plain', {});

      expect(getValue).toHaveBeenCalledTimes(2);
      expect(setValue).toHaveBeenCalledTimes(1);
      expect(readGenerations).not.toHaveBeenCalled();
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('refuses this.cache.invalidate(), naming the option', async () => {
    const error = await configurationErrorOf(
      server.callTool('forget', { targets: ['get_plain'] }, { authContext: alice }),
    );
    expect(error.message).toContain('invalidation: true');
  });

  it('refuses a tool that declares tags or invalidates before it runs', async () => {
    for (const tool of ['get_customer', 'update_customer']) {
      const error = await configurationErrorOf(server.callTool(tool, { id: '1' }, { authContext: alice }));
      expect(error.message).toContain('invalidation: true');
    }
    expect(executions).toBe(0);
  });
});

describe('CachePlugin generations that expire (#1628)', () => {
  @Tool({ name: 'get_rate', description: 'Reads a rate', inputSchema: {}, cache: { ttl: 60 } })
  class GetRateTool extends ToolContext {
    async execute() {
      executions += 1;
      return { execution: executions };
    }
  }

  async function ratesServer(defaultTTL: number): Promise<DirectMcpServer> {
    @App({
      id: 'rates',
      name: 'Rates',
      plugins: [CachePlugin.init({ type: 'memory', invalidation: true, defaultTTL })],
      tools: [GetRateTool, GetBalanceTool, ForgetTool],
    })
    class RatesApp {}
    return FrontMcpInstance.createDirect({
      info: { name: 'cache-generation-expiry', version: '1.0.0' },
      apps: [RatesApp],
      logging: { level: LogLevel.Off },
    });
  }

  const THIRTY_DAYS = 30 * 24 * 60 * 60;

  beforeEach(() => {
    executions = 0;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps a generation at least 30 days, then misses and stores afresh, never serving the invalidated entry', async () => {
    const server = await ratesServer(30);
    const renew = jest.spyOn(CacheMemoryProvider.prototype, 'renewGenerations');
    const start = Date.now();
    const now = jest.spyOn(Date, 'now');
    try {
      await call(server, 'get_rate', {});
      await call(server, 'forget', { targets: ['get_rate'] });
      expect(renew).toHaveBeenCalledWith(expect.any(Array), THIRTY_DAYS);
      await expect(call(server, 'get_rate', {})).resolves.toMatchObject({ execution: 2 });

      now.mockReturnValue(start + 59_000);
      await expect(call(server, 'get_rate', {})).resolves.toMatchObject({ execution: 2 });

      now.mockReturnValue(start + (THIRTY_DAYS + 1) * 1000);
      await expect(call(server, 'get_rate', {})).resolves.toMatchObject({ execution: 3 });
      await expect(call(server, 'get_rate', {})).resolves.toMatchObject({ execution: 3 });
    } finally {
      await server.dispose();
    }
  });

  it('keeps a generation past the longest entry TTL when that is longer than 30 days', async () => {
    const server = await ratesServer(THIRTY_DAYS * 2);
    const renew = jest.spyOn(CacheMemoryProvider.prototype, 'renewGenerations');
    try {
      await call(server, 'forget', { targets: ['get_rate'] });

      expect(renew).toHaveBeenCalledWith(expect.any(Array), THIRTY_DAYS * 2 + 5 * 60);
    } finally {
      await server.dispose();
    }
  });

  it('deletes what a call stored after an invalidation that came while it ran', async () => {
    const server = await ratesServer(30);
    const stored = jest.spyOn(CacheMemoryProvider.prototype, 'setValue');
    const deleted = jest.spyOn(CacheMemoryProvider.prototype, 'delete');
    try {
      await whileBalanceRuns(server, () => call(server, 'forget', { targets: ['get_balance'] }));

      expect(deleted).toHaveBeenCalledWith(stored.mock.calls[0][0]);
    } finally {
      await server.dispose();
    }
  });
});

describe('CachePlugin when a write cannot invalidate (#1628)', () => {
  let server: DirectMcpServer;

  /** Let the pause between two tries of a pending renewal pass. */
  const passRetryPause = () => {
    const now = Date.now.bind(Date);
    jest.spyOn(Date, 'now').mockImplementation(() => now() + 5_000);
  };

  beforeEach(async () => {
    executions = 0;
    server = await serverWith({ type: 'memory' });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await server.dispose();
  });

  it('keeps the result of a write the store cannot invalidate for, and serves none of those entries until it can', async () => {
    const renew = jest.spyOn(CacheMemoryProvider.prototype, 'renewGenerations');
    await call(server, 'get_customer', { id: '1' });
    renew.mockRejectedValue(new Error('store unreachable'));

    const written = await server.callTool('update_customer', { id: '1' }, { authContext: alice });

    expect(written.isError).toBeFalsy();
    expect(renew).toHaveBeenCalledTimes(3);
    await expect(call(server, 'get_customer', { id: '1' })).resolves.toMatchObject({ execution: 3 });
    await expect(call(server, 'get_customer', { id: '1' })).resolves.toMatchObject({ execution: 4 });

    renew.mockRestore();
    passRetryPause();
    await expect(call(server, 'get_customer', { id: '1' })).resolves.toMatchObject({ execution: 5 });
    await expect(call(server, 'get_customer', { id: '1' })).resolves.toMatchObject({ execution: 5 });
  });

  it('stores nothing for a call whose lookup skipped the cache, even when the generations are renewed while it runs', async () => {
    await call(server, 'get_balance', {});
    const renew = jest.spyOn(CacheMemoryProvider.prototype, 'renewGenerations').mockRejectedValue(new Error('down'));
    await server.callTool('reset_balance', {}, { authContext: alice });

    await whileBalanceRuns(server, async () => {
      renew.mockRestore();
      passRetryPause();
      await call(server, 'get_customer', { id: '1' });
    });

    await expect(call(server, 'get_balance', {})).resolves.toMatchObject({ execution: 4 });
    await expect(call(server, 'get_balance', {})).resolves.toMatchObject({ execution: 4 });
  });

  it('keeps the unrenewed generations of a newer write when an older renewal succeeds after it', async () => {
    await call(server, 'get_balance', {});
    let succeedLate!: () => void;
    jest
      .spyOn(CacheMemoryProvider.prototype, 'renewGenerations')
      .mockImplementationOnce(() => new Promise<void>((settle) => (succeedLate = settle)))
      .mockRejectedValue(new Error('down'));

    const olderWrite = server.callTool('reset_balance', {}, { authContext: alice });
    await server.callTool('reset_balance', {}, { authContext: alice });
    succeedLate();
    await olderWrite;

    await expect(call(server, 'get_balance', {})).resolves.toMatchObject({ execution: 2 });
  });

  it('refuses a target input for a tool this server does not have, and takes that tool named alone', async () => {
    const error = await configurationErrorOf(
      server.callTool('forget', { targets: [{ tool: 'elsewhere', input: { id: '1' } }] }, { authContext: alice }),
    );

    expect(error.message).toContain('elsewhere');
    await expect(call(server, 'forget', { targets: ['elsewhere'] })).resolves.toMatchObject({ forgotten: 1 });
  });

  it('refuses a write whose invalidates names an input its tool does not take, before the write runs', async () => {
    const error = await configurationErrorOf(server.callTool('rename_page', {}, { authContext: alice }));
    expect(error.message).toContain('list_page');
    expect(executions).toBe(0);
  });
});
