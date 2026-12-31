/**
 * A production server lists, once at startup, the state it keeps in memory, with the option that moves each store
 * (#1624). `storage: { memory: 'acknowledged' }` silences the list and `'error'` refuses to start with it.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { App, DynamicPlugin, event, LogLevel, Plugin, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { InMemoryStateError } from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { FrontMcpServerInstance } from '../../server/server.instance';
import type { PluginStoreInBrowser } from '../browser-stores';
import { inMemoryStoresOf, reportInMemoryState, servesSessions, type InMemoryStore } from '../memory-state';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

@Plugin({ name: 'notes' })
class NotesPlugin extends DynamicPlugin<Record<string, never>> {
  static override browserStores = (): PluginStoreInBrowser[] => [
    {
      plugin: 'NotesPlugin',
      option: undefined,
      memory: "type: 'memory'",
      inMemory: { store: 'NotesPlugin notes', option: "NotesPlugin type: 'redis'" },
    },
  ];
}

const payloadSchema = { id: z.string() };
@App({ id: 'orders', name: 'Orders', events: [event({ name: 'order.created', payloadSchema })] })
class OrdersApp {}

@App({ id: 'polled', name: 'Polled', events: [event({ name: 'order.polled', payloadSchema, delivery: ['poll'] })] })
class PolledApp {}

const SUBSCRIPTIONS = '  - webhook subscriptions to events, and their deliveries (set events.store)';
const SESSIONS = '  - sessions (set redis, or transport.persistence)';
const RATE_LIMITS = '  - rate-limit counts (set throttle.storage)';
const TASKS = '  - background tasks (set tasks.redis or tasks.sqlite, or tasks.enabled: false)';

function serverConfig(extra: Partial<FrontMcpConfigInput> = {}): FrontMcpConfigInput {
  return {
    info: { name: 'memory-state', version: '1.0.0' },
    apps: [DeskApp],
    auth: { mode: 'public' },
    storage: { memory: 'error' },
    logging: { level: LogLevel.Off, enableConsole: false },
    ...extra,
  } as FrontMcpConfigInput;
}

async function listedStores(extra: Partial<FrontMcpConfigInput> = {}): Promise<string[]> {
  const refusal = await FrontMcpInstance.createRequestListener(serverConfig(extra)).then(
    async (listener) => {
      await listener.close();
      return undefined;
    },
    (error: unknown) => error,
  );
  if (refusal === undefined) return [];
  expect(refusal).toBeInstanceOf(InMemoryStateError);
  return (refusal as Error).message.split('\n').filter((line) => line.startsWith('  - '));
}

function scopeKeeping(...stores: InMemoryStore[]) {
  return { inMemoryState: async () => stores };
}

const savedEnv = {
  NODE_ENV: process.env['NODE_ENV'],
  MCP_SESSION_SECRET: process.env['MCP_SESSION_SECRET'],
  JWT_SECRET: process.env['JWT_SECRET'],
};

beforeEach(() => {
  process.env['NODE_ENV'] = 'production';
  process.env['MCP_SESSION_SECRET'] = 'memory-state-spec-0123456789abcdef0123';
});

afterEach(() => {
  jest.restoreAllMocks();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('reportInMemoryState()', () => {
  const sessions = { store: 'sessions', option: 'redis' };
  const rateLimits = { store: 'rate-limit counts', option: 'throttle.storage' };

  it('warns once, listing each store once across scopes', async () => {
    const logger = { warn: jest.fn() };
    await reportInMemoryState(
      [scopeKeeping(sessions, rateLimits), scopeKeeping(sessions)],
      {},
      logger,
      'process',
      'node',
    );

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toBe(
      [
        'This production server keeps this state in memory, so it is lost on restart and not shared between instances:',
        '  - sessions (set redis)',
        '  - rate-limit counts (set throttle.storage)',
        "Set each store explicitly, or set storage: { memory: 'acknowledged' } to keep memory and silence this warning.",
      ].join('\n'),
    );
  });

  it('tells a serverless handler its state goes with any new instance', async () => {
    const logger = { warn: jest.fn() };
    await reportInMemoryState([scopeKeeping(sessions)], {}, logger, 'serverless', 'node');

    expect(logger.warn.mock.calls[0][0]).toContain(
      'lost whenever the platform starts a new instance, which can happen on any request, and not shared',
    );
  });

  it.each([
    ['acknowledged', { storage: { memory: 'acknowledged' as const } }, 'production', 'node'],
    ['outside production', {}, 'test', 'node'],
    ['in a browser page', {}, 'production', 'browser'],
  ])('says nothing %s', async (_label, config, nodeEnv, runtime) => {
    process.env['NODE_ENV'] = nodeEnv;
    const logger = { warn: jest.fn() };
    await reportInMemoryState([scopeKeeping(sessions)], config, logger, 'process', runtime);

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('says nothing when every store is shared', async () => {
    const logger = { warn: jest.fn() };
    await reportInMemoryState([scopeKeeping()], {}, logger, 'process', 'node');

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("refuses with storage: { memory: 'error' }, with the same list", async () => {
    const refusal = reportInMemoryState(
      [scopeKeeping(sessions)],
      { storage: { memory: 'error' } },
      undefined,
      'process',
      'node',
    );

    await expect(refusal).rejects.toBeInstanceOf(InMemoryStateError);
    await expect(refusal).rejects.toMatchObject({
      code: 'IN_MEMORY_STATE',
      message: expect.stringContaining('  - sessions (set redis)'),
    });
  });
});

describe('inMemoryStoresOf()', () => {
  it("lists the SDK's stores first, then the plugins'", () => {
    const plugin = { store: 'NotesPlugin notes', option: "NotesPlugin type: 'redis'" };
    const stores = inMemoryStoresOf({
      sessions: false,
      signIns: true,
      rateLimits: false,
      tasks: false,
      elicitation: true,
      eventStore: true,
      eventSubscriptions: false,
      jobs: false,
      credentials: true,
      plugins: [plugin],
    });

    expect(stores.map(({ store }) => store)).toEqual([
      'sign-ins, authorization codes and refresh tokens',
      'pending elicitation requests',
      'SSE resumability events',
      'authProviders credentials',
      'NotesPlugin notes',
    ]);
  });
});

describe('servesSessions()', () => {
  it('is false for a stateless-only transport', () => {
    expect(servesSessions({ sse: false, streamable: false, json: false, legacy: false })).toBe(false);
    expect(servesSessions({ sse: false, streamable: true, json: false, legacy: false })).toBe(true);
  });
});

describe('the stores a production server lists', () => {
  it('lists sessions, the default rate limit and background tasks for a server with no stores', async () => {
    expect(await listedStores()).toEqual([SESSIONS, RATE_LIMITS, TASKS]);
  });

  it('starts a stateless server with no throttle and no tasks', async () => {
    const stores = await listedStores({
      throttle: { enabled: false },
      transport: { protocol: 'stateless-api' },
      tasks: { enabled: false },
    });

    expect(stores).toEqual([]);
  });

  it.each([
    [
      'local auth',
      { auth: { mode: 'local', login: { unverified: true } } },
      '  - sign-ins, authorization codes and refresh tokens (set auth.tokenStorage)',
    ],
    ['jobs', { jobs: { enabled: true } }, '  - job and workflow runs (set jobs.store)'],
    [
      'the authProviders vault',
      { authProvidersVault: { enabled: true } },
      '  - authProviders credentials (set authProvidersVault.storage)',
    ],
    [
      'a plugin that declares a memory store',
      { plugins: [NotesPlugin] },
      "  - NotesPlugin notes (set NotesPlugin type: 'redis')",
    ],
  ])('lists %s', async (_label, extra, line) => {
    process.env['JWT_SECRET'] = 'memory-state-spec-jwt-0123456789abcdef0123';

    expect(await listedStores(extra as Partial<FrontMcpConfigInput>)).toContain(line);
  });

  it('lists webhook subscriptions only where the server takes some and keeps them in memory', async () => {
    process.env['JWT_SECRET'] = 'memory-state-spec-jwt-0123456789abcdef0123';
    process.env['MCP_EVENTS_SECRET'] = 'memory-state-spec-events-0123456789abcdef';
    const auth = { mode: 'local', login: { unverified: true } } as never;
    const listed = async (extra: Partial<FrontMcpConfigInput>) =>
      (await listedStores({ auth, ...extra })).includes(SUBSCRIPTIONS);

    try {
      expect(await listed({ apps: [OrdersApp] })).toBe(true);
      expect(await listed({ apps: [OrdersApp], events: { store: { sqlite: { path: ':memory:' } } } })).toBe(false);
      expect(await listed({ apps: [OrdersApp], events: { webhook: { enabled: false } } })).toBe(false);
      expect(await listed({ apps: [OrdersApp], auth: { mode: 'public' } })).toBe(false);
      expect(await listed({ apps: [PolledApp] })).toBe(false);
    } finally {
      delete process.env['MCP_EVENTS_SECRET'];
    }
  });

  it('bootstrap() refuses with the restart wording, before the server listens', async () => {
    const start = jest.spyOn(FrontMcpServerInstance.prototype, 'start').mockResolvedValue(undefined);

    await expect(FrontMcpInstance.bootstrap(serverConfig())).rejects.toMatchObject({
      code: 'IN_MEMORY_STATE',
      message: expect.stringContaining('lost on restart'),
    });
    expect(start).not.toHaveBeenCalled();
  });

  it('runUnixSocket() refuses with the same list, before the server listens', async () => {
    const start = jest.spyOn(FrontMcpServerInstance.prototype, 'start').mockResolvedValue(undefined);

    const refusal = FrontMcpInstance.runUnixSocket({
      ...serverConfig(),
      socketPath: '/tmp/frontmcp-memory-state.sock',
    });

    await expect(refusal).rejects.toMatchObject({
      code: 'IN_MEMORY_STATE',
      message: expect.stringContaining(SESSIONS),
    });
    expect(start).not.toHaveBeenCalled();
  });

  it('starts a server that acknowledges its memory stores', async () => {
    const listener = await FrontMcpInstance.createRequestListener(
      serverConfig({ storage: { memory: 'acknowledged' } }),
    );
    await listener.close();
  });
});
