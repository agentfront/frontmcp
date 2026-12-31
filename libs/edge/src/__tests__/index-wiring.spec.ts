/**
 * White-box unit tests for `createEdgeMcp`'s WIRING — the managed-mode plugin
 * load, the refresh controller, cache resolution, the env→process.env bridge,
 * skill-index warm-up, the Cron `scheduled` entrypoint, and the Durable Object
 * factory hand-off.
 *
 * Unlike `index.spec.ts` (which boots a real scope and serves MCP end-to-end),
 * this spec mocks every external seam — `@frontmcp/sdk`, the lazily imported
 * `@frontmcp/plugin-skilled-openapi`, and `./session-host` — so each branch of
 * the factory is driven deterministically without standing up a server.
 */
import 'reflect-metadata';

import { startSharedWork } from '@frontmcp/utils';

import {
  buildManagedOpenApiPluginOptions,
  createEdgeMcp,
  createKvBundleCache,
  createKvSkillIndexCache,
  kvBundleCacheFromEnv,
  kvSkillIndexCacheFromEnv,
  type EdgeMcpConfig,
} from '../index';
import { PushReplayDurableObject } from '../push-replay';

// ---- mocks -----------------------------------------------------------------

const createForGraph = jest.fn();
const tick = jest.fn(async (_env: unknown) => undefined);
/** Each clock the module makes, in order: the first is the Worker's own. */
const clocks: object[] = [];
const createServerFetchHandler = jest.fn();

jest.mock('@frontmcp/sdk', () => {
  // The deferred-build helpers are plain logic; use the real ones.
  const { createDeferredServerBuild, describeConfigIssues, startupFailureResponse } =
    jest.requireActual('@frontmcp/sdk');
  return {
    // The startup checks on the config (see index.spec.ts); none of these configs declares anything they refuse.
    assertStaticStartupConfig: () => undefined,
    assertExplicitAuth: () => undefined,
    applyProductionThrottle: () => undefined,
    reportEdgeStartup: async () => undefined,
    FrontMcpInstance: { createForGraph: (...args: unknown[]) => createForGraph(...args) },
    createServerFetchHandler: (...args: unknown[]) => createServerFetchHandler(...args),
    createDeferredServerBuild,
    describeConfigIssues,
    startupFailureResponse,
    ServerClock: class {
      readonly tick = tick;
      constructor(readonly options: unknown) {
        clocks.push(this);
      }
    },
  };
});

// Lazily-imported optional peer. We capture init() args + return a fake plugin.
const pluginInit = jest.fn((_opts: unknown) => ({ __plugin: true }));
jest.mock('@frontmcp/plugin-skilled-openapi', () => ({
  __esModule: true,
  default: { init: (opts: unknown) => pluginInit(opts) },
}));

// Session host seam — assert the factory delegates, without the DO internals.
const createEdgeSessionRouter = jest.fn<string, unknown[]>(() => 'ROUTER');
const createEdgeSessionDurableObject = jest.fn<unknown, unknown[]>(() => class FakeDO {});
jest.mock('../session-host', () => ({
  createEdgeSessionRouter: (...args: unknown[]) => createEdgeSessionRouter(...args),
  createEdgeSessionDurableObject: (...args: unknown[]) => createEdgeSessionDurableObject(...args),
  warningWithoutSessionObjects: () => undefined,
}));

// ---- helpers ---------------------------------------------------------------

interface FakeSkills {
  setIndexCache: jest.Mock;
  warmIndex: jest.Mock;
}

function makeScope(skills?: Partial<FakeSkills>): { logger: { info: jest.Mock }; skills?: FakeSkills } {
  const logger = { info: jest.fn() };
  if (!skills) return { logger };
  return {
    logger,
    skills: {
      setIndexCache: skills.setIndexCache ?? jest.fn(),
      warmIndex: skills.warmIndex ?? jest.fn(async () => undefined),
    },
  };
}

/** A built instance whose only scope, and so its primary scope, is `scope`. */
function builtInstance(scope?: unknown): {
  config: Record<string, unknown>;
  getScopes: () => unknown[];
  getPrimaryScope: () => unknown;
  createMetricsService: () => Promise<undefined>;
  releaseFailedStart: (error: unknown) => Promise<never>;
  emitProvidersReady: () => Promise<void>;
} {
  return {
    config: {},
    getScopes: () => (scope ? [scope] : []),
    getPrimaryScope: () => scope,
    createMetricsService: async () => undefined,
    releaseFailedStart: async (error) => {
      throw error;
    },
    emitProvidersReady: async () => undefined,
  };
}

function mockScopeBuild(scope: unknown): void {
  createForGraph.mockResolvedValue(builtInstance(scope));
}

const BASE: EdgeMcpConfig = {
  info: { name: 'edge', version: '1.0.0' },
  apps: [],
  tasks: { enabled: false },
} as unknown as EdgeMcpConfig;

const MANAGED = {
  loadPlugin: () => import('@frontmcp/plugin-skilled-openapi'),
  endpoint: 'https://cloud.example.dev/v1/bundles/acme',
  authToken: 'tok',
  expectedAudience: 'acme:prod',
  jwksUrl: 'https://cloud.example.dev/.well-known/jwks.json',
  expectedIssuer: 'https://cloud.example.dev',
};

beforeEach(() => {
  createForGraph.mockReset();
  tick.mockClear();
  clocks.length = 0;
  createServerFetchHandler.mockReset();
  pluginInit.mockClear();
  createEdgeSessionRouter.mockClear();
  createEdgeSessionDurableObject.mockClear();
  createServerFetchHandler.mockReturnValue(jest.fn(async () => new Response('handler-ok', { status: 200 })));
  // Scrub any keys the bridge test sets so the once-only bridge can re-run.
  delete (process.env as Record<string, string>)['EDGE_TEST_VAR'];
  delete (process.env as Record<string, string>)['EDGE_TEST_PREEXISTING'];
});

// ---- construction ----------------------------------------------------------

describe('createEdgeMcp — construction', () => {
  it('returns a module with fetch + a Durable Object class, no scheduled in plain mode', () => {
    mockScopeBuild(makeScope());
    const edge = createEdgeMcp(BASE);
    expect(typeof edge.fetch).toBe('function');
    expect(typeof edge.SessionDurableObject).toBe('function');
    expect(edge.scheduled).toBeUndefined();
    // The DO factory is wired with buildScope + the env bridge.
    expect(createEdgeSessionDurableObject).toHaveBeenCalledTimes(1);
    const [buildScopeArg, bridgeArg] = createEdgeSessionDurableObject.mock.calls[0];
    expect(typeof buildScopeArg).toBe('function');
    expect(typeof bridgeArg).toBe('function');
  });

  it('only builds the session router when sessions are configured', () => {
    mockScopeBuild(makeScope());
    createEdgeMcp(BASE);
    expect(createEdgeSessionRouter).not.toHaveBeenCalled();

    createEdgeMcp({ ...BASE, sessions: {} } as EdgeMcpConfig);
    expect(createEdgeSessionRouter).toHaveBeenCalledWith('FRONTMCP_SESSIONS');

    createEdgeMcp({ ...BASE, sessions: { binding: 'MY_SESSIONS' } } as EdgeMcpConfig);
    expect(createEdgeSessionRouter).toHaveBeenLastCalledWith('MY_SESSIONS');
  });
});

// ---- lazy build + memoization ---------------------------------------------

describe('createEdgeMcp — lazy build & memoization', () => {
  it('builds the scope on first fetch (serve:false) and passes the sessionRouter only when set', async () => {
    const scope = makeScope();
    mockScopeBuild(scope);

    const plain = createEdgeMcp(BASE);
    await plain.fetch(new Request('https://w/'), { K: 1 });
    expect(createForGraph).toHaveBeenCalledTimes(1);
    expect(createForGraph.mock.calls[0][0]).toMatchObject({ serve: false });
    // No sessions → the last arg is an empty options object.
    expect(createServerFetchHandler).toHaveBeenCalledWith(scope, [scope], {});

    createServerFetchHandler.mockClear();
    createForGraph.mockClear();
    mockScopeBuild(scope);
    const stateful = createEdgeMcp({ ...BASE, sessions: {} } as EdgeMcpConfig);
    await stateful.fetch(new Request('https://w/'));
    expect(createServerFetchHandler).toHaveBeenCalledWith(scope, [scope], { sessionRouter: 'ROUTER' });
  });

  it('memoizes the handler across requests (build runs once)', async () => {
    mockScopeBuild(makeScope());
    const edge = createEdgeMcp(BASE);
    await edge.fetch(new Request('https://w/'));
    await edge.fetch(new Request('https://w/'));
    expect(createForGraph).toHaveBeenCalledTimes(1);
  });

  it('answers a failed build, keeps it for its retry delay, then the next request retries', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const now = jest.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000_000);
      createForGraph.mockRejectedValueOnce(new Error('build failed')).mockResolvedValueOnce(builtInstance(makeScope()));
      const edge = createEdgeMcp(BASE);

      const refused = await edge.fetch(new Request('https://w/'));
      const refusedAgain = await edge.fetch(new Request('https://w/'));
      expect([refused.status, refusedAgain.status]).toEqual([503, 503]);
      expect(refused.headers.get('retry-after')).toBe('1');
      expect(createForGraph).toHaveBeenCalledTimes(1);

      now.mockReturnValue(1_001_000);
      const res = await edge.fetch(new Request('https://w/'));
      expect(res.status).toBe(200);
      expect(createForGraph).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
      consoleError.mockRestore();
    }
  });

  it('answers 503 and logs a descriptive error when the config produces no scope', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      createForGraph.mockResolvedValue(builtInstance());
      const edge = createEdgeMcp(BASE);

      const res = await edge.fetch(new Request('https://w/'));

      expect(res.status).toBe(503);
      expect(((await res.json()) as { code: string }).code).toBe('SERVER_START_FAILED');
      expect(String(consoleError.mock.calls[0]?.[1])).toMatch(/produced no scope/);
    } finally {
      consoleError.mockRestore();
    }
  });
});

// ---- env → process.env bridge ---------------------------------------------

describe('createEdgeMcp — env bridge', () => {
  // `bridgeEnvToProcessEnv` flips a module-scoped `envBridged` flag after the
  // first successful copy, so a fresh module registry is required to observe the
  // copy itself (other tests above have already tripped it on the shared module).
  async function freshCreateEdgeMcp(): Promise<typeof createEdgeMcp> {
    let factory: typeof createEdgeMcp = createEdgeMcp;
    await jest.isolateModulesAsync(async () => {
      const mod = await import('../index');
      factory = mod.createEdgeMcp;
    });
    return factory;
  }

  it('copies string env vars into process.env without clobbering pre-existing values', async () => {
    process.env['EDGE_TEST_PREEXISTING'] = 'original';
    mockScopeBuild(makeScope());
    const factory = await freshCreateEdgeMcp();
    const edge = factory(BASE);

    await edge.fetch(new Request('https://w/'), {
      EDGE_TEST_VAR: 'from-worker',
      EDGE_TEST_PREEXISTING: 'should-not-win',
      EDGE_TEST_NUMBER: 123, // non-string is skipped
    });

    expect(process.env['EDGE_TEST_VAR']).toBe('from-worker');
    expect(process.env['EDGE_TEST_PREEXISTING']).toBe('original');
    expect((process.env as Record<string, unknown>)['EDGE_TEST_NUMBER']).toBeUndefined();
  });

  it('is a no-op for a non-object env (does not throw)', async () => {
    mockScopeBuild(makeScope());
    const factory = await freshCreateEdgeMcp();
    const edge = factory(BASE);
    await expect(edge.fetch(new Request('https://w/'), undefined)).resolves.toBeDefined();
  });

  it('is a no-op when the host runtime exposes no process.env to bridge into', async () => {
    // A pure V8 isolate has no `process`; the bridge must early-return instead
    // of throwing. Temporarily strip `globalThis.process` for an isolated module.
    const original = (globalThis as { process?: unknown }).process;
    try {
      delete (globalThis as { process?: unknown }).process;
      mockScopeBuild(makeScope());
      const factory = await freshCreateEdgeMcp();
      const edge = factory(BASE);
      const res = await edge.fetch(new Request('https://w/'), { SOME_VAR: 'value' });
      expect(res.status).toBe(200);
    } finally {
      (globalThis as { process?: unknown }).process = original;
    }
  });

  it('early-returns when `process` exists but has no `env` object', async () => {
    // Exercises the `proc?.env` nullish branch where `process` is present but
    // `process.env` is undefined (some restricted runtimes).
    const original = (globalThis as { process?: unknown }).process;
    try {
      (globalThis as { process?: unknown }).process = {};
      mockScopeBuild(makeScope());
      const factory = await freshCreateEdgeMcp();
      const edge = factory(BASE);
      const res = await edge.fetch(new Request('https://w/'), { SOME_VAR: 'value' });
      expect(res.status).toBe(200);
    } finally {
      (globalThis as { process?: unknown }).process = original;
    }
  });

  it('skips non-string env values without touching the comparison side', async () => {
    // Drives the `typeof value === 'string'` short-circuit (left-false) so the
    // `&& proc.env[key] === undefined` right side is never evaluated.
    mockScopeBuild(makeScope());
    const factory = await freshCreateEdgeMcp();
    const edge = factory(BASE);
    const res = await edge.fetch(new Request('https://w/'), {
      EDGE_TEST_OBJECT: { nested: true },
      EDGE_TEST_BOOL: true,
    });
    expect(res.status).toBe(200);
    expect((process.env as Record<string, unknown>)['EDGE_TEST_OBJECT']).toBeUndefined();
    expect((process.env as Record<string, unknown>)['EDGE_TEST_BOOL']).toBeUndefined();
  });
});

// ---- skill-index cache wiring ---------------------------------------------

describe('createEdgeMcp — skill-index cache wiring', () => {
  it('skips wiring when skillIndex is not configured', async () => {
    const skills: FakeSkills = { setIndexCache: jest.fn(), warmIndex: jest.fn(async () => undefined) };
    mockScopeBuild(makeScope(skills));
    await createEdgeMcp(BASE).fetch(new Request('https://w/'));
    expect(skills.setIndexCache).not.toHaveBeenCalled();
  });

  it('attaches the cache + warms the index when a binding is present on env', async () => {
    const skills: FakeSkills = { setIndexCache: jest.fn(), warmIndex: jest.fn(async () => undefined) };
    mockScopeBuild(makeScope(skills));
    const kv = { get: jest.fn(async () => null), put: jest.fn(async () => undefined) };

    await createEdgeMcp({ ...BASE, skillIndex: { binding: 'IDX' } } as EdgeMcpConfig).fetch(new Request('https://w/'), {
      IDX: kv,
    });

    expect(skills.setIndexCache).toHaveBeenCalledTimes(1);
    expect(skills.warmIndex).toHaveBeenCalledTimes(1);
  });

  it('resolves a factory-form skillIndex against env', async () => {
    const skills: FakeSkills = { setIndexCache: jest.fn(), warmIndex: jest.fn(async () => undefined) };
    mockScopeBuild(makeScope(skills));
    const cache = { get: jest.fn(), set: jest.fn() };
    const factory = jest.fn(() => cache);

    await createEdgeMcp({ ...BASE, skillIndex: factory } as unknown as EdgeMcpConfig).fetch(new Request('https://w/'), {
      anything: 1,
    });

    expect(factory).toHaveBeenCalledWith({ anything: 1 });
    expect(skills.setIndexCache).toHaveBeenCalledWith(cache);
  });

  it('skips wiring when the factory yields no cache', async () => {
    const skills: FakeSkills = { setIndexCache: jest.fn(), warmIndex: jest.fn(async () => undefined) };
    mockScopeBuild(makeScope(skills));

    await createEdgeMcp({ ...BASE, skillIndex: () => undefined } as unknown as EdgeMcpConfig).fetch(
      new Request('https://w/'),
    );
    expect(skills.setIndexCache).not.toHaveBeenCalled();
  });

  it('skips wiring when the scope skills registry lacks the cache hooks', async () => {
    // scope.skills present but missing setIndexCache/warmIndex → graceful skip.
    mockScopeBuild({ skills: {} });
    const edge = createEdgeMcp({ ...BASE, skillIndex: { binding: 'IDX' } } as EdgeMcpConfig);
    await expect(
      edge.fetch(new Request('https://w/'), { IDX: { get: jest.fn(), put: jest.fn() } }),
    ).resolves.toBeDefined();
  });

  it('swallows a warmIndex failure so a KV hiccup never bricks boot', async () => {
    const skills: FakeSkills = {
      setIndexCache: jest.fn(),
      warmIndex: jest.fn(async () => {
        throw new Error('kv hiccup');
      }),
    };
    mockScopeBuild(makeScope(skills));
    const edge = createEdgeMcp({ ...BASE, skillIndex: { binding: 'IDX' } } as EdgeMcpConfig);

    const res = await edge.fetch(new Request('https://w/'), { IDX: { get: jest.fn(), put: jest.fn() } });
    expect(res.status).toBe(200);
    expect(skills.warmIndex).toHaveBeenCalled();
  });
});

// ---- clock -----------------------------------------------------------------

describe('createEdgeMcp — clock', () => {
  const clock = { store: { type: 'cloudflare-d1' } } as const;
  const EVERY_MINUTE = { cron: '* * * * *', scheduledTime: 0 };

  it('ticks when the Cron Trigger calls, on the server it built with that clock, and keeps the option from it', async () => {
    mockScopeBuild(makeScope());
    const edge = createEdgeMcp({ ...BASE, clock });
    const env = { FRONTMCP_DB: {} };

    await edge.scheduled?.(EVERY_MINUTE, env);

    expect(tick).toHaveBeenCalledWith(env);
    expect(createForGraph).toHaveBeenCalledWith(expect.not.objectContaining({ clock }), { clock: clocks[0] });
    expect(clocks[0]).toMatchObject({ options: clock });
  });

  it('goes on with its start, and with work that a tick shares, after the Cron run ended', async () => {
    mockScopeBuild(makeScope());
    const edge = createEdgeMcp({ ...BASE, clock });
    let endShared = (): void => undefined;
    tick.mockImplementationOnce(async () => {
      void startSharedWork(() => new Promise<void>((resolve) => (endShared = resolve)));
      return undefined;
    });
    const ctx = { waitUntil: jest.fn() };
    (globalThis as Record<string, unknown>)['EdgeRuntime'] = 'edge-runtime';

    try {
      await edge.scheduled?.(EVERY_MINUTE, {}, ctx);
    } finally {
      delete (globalThis as Record<string, unknown>)['EdgeRuntime'];
    }

    expect(ctx.waitUntil.mock.calls).toEqual([[expect.any(Promise)], [expect.any(Promise)]]);
    const ended = jest.fn();
    const shared = ctx.waitUntil.mock.calls[1][0].then(ended);
    await new Promise((resolve) => setImmediate(resolve));
    expect(ended).not.toHaveBeenCalled();
    endShared();
    await shared;
  });

  it('ticks for no request, whatever it asks for', async () => {
    mockScopeBuild(makeScope());
    const edge = createEdgeMcp({ ...BASE, clock });

    for (const path of ['scheduled', '__scheduled?cron=*+*+*+*+*', 'cdn-cgi/handler/scheduled', 'tick']) {
      const headers = { 'cf-cron': '* * * * *', 'x-frontmcp-clock': 'tick' };
      await edge.fetch(new Request(`https://worker.example.com/${path}`, { method: 'POST', headers }), {});
    }

    expect(tick).not.toHaveBeenCalled();
  });

  it('fails the call of the Cron Trigger when some work of the tick failed', async () => {
    mockScopeBuild(makeScope());
    tick.mockRejectedValueOnce(new Error('Some work of the clock failed'));
    const edge = createEdgeMcp({ ...BASE, clock });

    await expect(edge.scheduled?.(EVERY_MINUTE, {})).rejects.toThrow('Some work of the clock failed');
  });

  it('gives the server of a session its own clock, which nothing calls', async () => {
    mockScopeBuild(makeScope());
    createEdgeMcp({ ...BASE, clock, sessions: {} });
    const [buildScope] = createEdgeSessionDurableObject.mock.calls[0] as [(env: unknown) => Promise<unknown>];

    await buildScope({});

    expect(clocks).toHaveLength(2);
    expect(createForGraph.mock.calls[0][1]).toEqual({ clock: clocks[1] });
    expect(createForGraph.mock.calls[0][1].clock).not.toBe(clocks[0]);
  });
});

// ---- managed mode ----------------------------------------------------------

describe('createEdgeMcp — managed mode', () => {
  it('exposes a scheduled handler and lazily loads + inits the plugin on first build', async () => {
    mockScopeBuild(makeScope());
    const edge = createEdgeMcp({ ...BASE, managed: MANAGED } as EdgeMcpConfig);

    expect(typeof edge.scheduled).toBe('function');
    // No plugin load until the first request/cron.
    expect(pluginInit).not.toHaveBeenCalled();

    await edge.fetch(new Request('https://w/'), {});
    expect(pluginInit).toHaveBeenCalledTimes(1);

    // The plugin + the runtime-deps provider are merged into the config.
    const cfg = createForGraph.mock.calls[0][0] as { plugins?: unknown[]; providers?: Array<{ provide: symbol }> };
    expect(cfg.plugins).toContainEqual({ __plugin: true });
    const provider = (cfg.providers ?? []).find((p) => typeof p.provide === 'symbol');
    expect(provider).toBeDefined();
  });

  const APPLIED = { status: 'applied', bundleId: 'acme:billing', bundleVersion: '2.0.0', at: '2026-11-05T08:00:00Z' };

  /** Capture the controller passed to the plugin provider, and attach the scheduler the plugin would hand it. */
  function attachScheduler(outcome: Record<string, unknown> = APPLIED): { start: jest.Mock; refresh: jest.Mock } {
    const scheduler = { start: jest.fn(async () => outcome), refresh: jest.fn(async () => outcome) };
    createForGraph.mockImplementation(async (cfg: { providers?: Array<{ provide: symbol; useValue: unknown }> }) => {
      const provider = (cfg.providers ?? []).find((p) => typeof p.provide === 'symbol');
      const controller = provider?.useValue as { attach: (attached: typeof scheduler) => void };
      controller.attach(scheduler);
      return builtInstance(makeScope());
    });
    return scheduler;
  }

  it('scheduled() that builds the scope starts the bundle sync instead of pulling again; the next run refreshes', async () => {
    const scheduler = attachScheduler();
    const edge = createEdgeMcp({ ...BASE, managed: MANAGED } as EdgeMcpConfig);
    if (!edge.scheduled) throw new Error('expected scheduled handler in managed mode');

    await edge.scheduled({}, { SECRET: 'x' });
    const firstRun = { start: scheduler.start.mock.calls.length, refresh: scheduler.refresh.mock.calls.length };
    await edge.scheduled({}, { SECRET: 'x' });

    expect(createForGraph).toHaveBeenCalledTimes(1);
    expect(firstRun).toEqual({ start: 1, refresh: 0 });
    expect(scheduler.refresh).toHaveBeenCalledTimes(1);
    expect(scheduler.start).toHaveBeenCalledTimes(1);
  });

  it('scheduled() ticks for the trigger of the clock, and refreshes the bundle for every other one', async () => {
    const scheduler = attachScheduler();
    const clock = { cron: '*/2 * * * *', store: { type: 'cloudflare-d1' } } as const;
    const edge = createEdgeMcp({ ...BASE, clock, managed: MANAGED } as EdgeMcpConfig);

    await edge.scheduled?.({ cron: '*/2 * * * *' }, {});
    expect({ ticks: tick.mock.calls.length, refreshes: scheduler.refresh.mock.calls.length }).toEqual({
      ticks: 1,
      refreshes: 0,
    });
    await edge.scheduled?.({ cron: '*/30 * * * *' }, {});

    expect(tick).toHaveBeenCalledTimes(1);
    expect(scheduler.refresh).toHaveBeenCalledTimes(1);
  });

  it('scheduled() fails with what went wrong at every endpoint, not only at the first', async () => {
    const schedulers = [
      { ...APPLIED, status: 'refused', reason: 'signature is wrong' },
      APPLIED,
      { status: 'failed', reason: 'the source answered 503' },
    ].map((outcome) => ({ start: jest.fn(async () => outcome), refresh: jest.fn(async () => outcome) }));
    const broken = { start: jest.fn().mockRejectedValue(new Error('no bundle key')), refresh: jest.fn() };
    createForGraph.mockImplementation(async (cfg: { providers?: Array<{ provide: symbol; useValue: unknown }> }) => {
      const provider = (cfg.providers ?? []).find((p) => typeof p.provide === 'symbol');
      const controller = provider?.useValue as { attach: (attached: unknown) => void };
      [...schedulers, broken].forEach((scheduler) => controller.attach(scheduler));
      return builtInstance(makeScope());
    });
    const edge = createEdgeMcp({ ...BASE, managed: MANAGED } as EdgeMcpConfig);

    const failure = await edge.scheduled?.({}, {}).catch((error: Error) => error.message);

    expect(failure).toMatch(/signature is wrong[\s\S]*the source answered 503[\s\S]*no bundle key/);
    expect(String(failure).split('\n')).toHaveLength(3);
  });

  it('scheduled() after a request has built the scope refreshes the bundle', async () => {
    const scheduler = attachScheduler();
    const edge = createEdgeMcp({ ...BASE, managed: MANAGED } as EdgeMcpConfig);
    if (!edge.scheduled) throw new Error('expected scheduled handler in managed mode');

    await edge.fetch(new Request('https://worker.example.com/healthz'), {});
    await edge.scheduled({}, {});

    expect(scheduler.start).not.toHaveBeenCalled();
    expect(scheduler.refresh).toHaveBeenCalledTimes(1);
  });

  it('scheduled() refreshes the bundle of the server that serves, also when a session object has built its own', async () => {
    const serving = attachScheduler();
    const edge = createEdgeMcp({ ...BASE, managed: MANAGED } as EdgeMcpConfig);
    if (!edge.scheduled) throw new Error('expected scheduled handler in managed mode');
    await edge.fetch(new Request('https://worker.example.com/healthz'), {});
    const ofSession = attachScheduler();
    const buildScope = createEdgeSessionDurableObject.mock.calls[0][0] as (env: unknown) => Promise<unknown>;
    await buildScope({});

    await edge.scheduled({}, {});

    expect(serving.refresh).toHaveBeenCalledTimes(1);
    expect(ofSession.refresh).not.toHaveBeenCalled();
  });

  it('goes on building the server after the request or the Cron run that needed it first ended', async () => {
    (globalThis as Record<string, unknown>)['EdgeRuntime'] = 'edge-runtime';
    try {
      for (const start of ['fetch', 'scheduled'] as const) {
        attachScheduler();
        const edge = createEdgeMcp({ ...BASE, managed: MANAGED } as EdgeMcpConfig);
        if (!edge.scheduled) throw new Error('expected scheduled handler in managed mode');
        const ctx = { waitUntil: jest.fn() };

        if (start === 'fetch') await edge.fetch(new Request('https://worker.example.com/healthz'), {}, ctx);
        else await edge.scheduled({}, {}, ctx);

        expect(ctx.waitUntil.mock.calls).toEqual([[expect.any(Promise)]]);
      }
    } finally {
      delete (globalThis as Record<string, unknown>)['EdgeRuntime'];
    }
  });

  it('goes on with a pull that requests share after the Cron run that started it ended', async () => {
    (globalThis as Record<string, unknown>)['EdgeRuntime'] = 'edge-runtime';
    try {
      const scheduler = attachScheduler();
      const pull = async () => {
        void startSharedWork(async () => undefined);
        return APPLIED;
      };
      scheduler.start.mockImplementation(pull);
      scheduler.refresh.mockImplementation(pull);
      const edge = createEdgeMcp({ ...BASE, managed: MANAGED } as EdgeMcpConfig);
      const [first, next] = [{ waitUntil: jest.fn() }, { waitUntil: jest.fn() }];

      await edge.scheduled?.({}, {}, first);
      await edge.scheduled?.({}, {}, next);

      // The first run builds the server too
      expect(first.waitUntil).toHaveBeenCalledTimes(2);
      expect(next.waitUntil).toHaveBeenCalledTimes(1);
    } finally {
      delete (globalThis as Record<string, unknown>)['EdgeRuntime'];
    }
  });

  it.each([
    ['applied', APPLIED],
    ['was the bundle served', { ...APPLIED, status: 'unchanged' }],
  ])('scheduled() resolves when the bundle it pulled %s', async (_label, outcome) => {
    attachScheduler(outcome);
    const edge = createEdgeMcp({ ...BASE, managed: MANAGED } as EdgeMcpConfig);
    if (!edge.scheduled) throw new Error('expected scheduled handler in managed mode');

    await expect(edge.scheduled({}, {})).resolves.toBeUndefined();
    await expect(edge.scheduled({}, {})).resolves.toBeUndefined();
  });

  it.each([
    [
      'the bundle it pulled was refused',
      { status: 'refused', bundleId: 'acme:billing', bundleVersion: '3.0.0', reason: 'digest mismatch' },
      '[frontmcp/edge] Cron refresh: bundle acme:billing@3.0.0 was not applied: digest mismatch',
    ],
    [
      'the isolate started on a pulled bundle older than the cached one, which serves',
      {
        status: 'refused',
        bundleId: 'acme:billing',
        bundleVersion: '1.0.0',
        reason: 'older than the cached bundle acme:billing@2.0.0',
        cacheFallback: true,
      },
      '[frontmcp/edge] Cron refresh: bundle acme:billing@1.0.0 was not applied, so the cached bundle serves: older than the cached bundle acme:billing@2.0.0',
    ],
    [
      'its pull failed',
      { status: 'failed', reason: 'pull responded 503', cacheFallback: false },
      '[frontmcp/edge] Cron refresh: the bundle pull failed: pull responded 503',
    ],
    [
      'its pull failed and the cached bundle serves',
      { status: 'failed', reason: 'fetch failed', cacheFallback: true },
      '[frontmcp/edge] Cron refresh: the bundle pull failed, so the cached bundle serves: fetch failed',
    ],
    [
      'its pull token expired',
      {
        status: 'failed',
        reason: '[saas-source] pull token rejected: not a valid token',
        tokenFailure: 'expired',
        cacheFallback: false,
      },
      '[frontmcp/edge] Cron refresh: the bundle pull failed (token check: expired): [saas-source] pull token rejected: not a valid token',
    ],
    [
      'its JWKS could not be read and the cached bundle serves',
      { status: 'failed', reason: 'fetch failed', tokenFailure: 'jwks_unavailable', cacheFallback: true },
      '[frontmcp/edge] Cron refresh: the bundle pull failed (token check: jwks_unavailable), so the cached bundle serves: fetch failed',
    ],
  ])('scheduled() throws, so the run counts as failed, when %s', async (_label, outcome, message) => {
    attachScheduler(outcome);
    const edge = createEdgeMcp({ ...BASE, managed: MANAGED } as EdgeMcpConfig);
    if (!edge.scheduled) throw new Error('expected scheduled handler in managed mode');

    await expect(edge.scheduled({}, {})).rejects.toThrow(message);
    await expect(edge.scheduled({}, {})).rejects.toThrow(message);
  });

  it('scheduled() refreshes the bundle of every endpoint, and throws when one of them refuses it', async () => {
    const outcomes = [
      APPLIED,
      { status: 'refused', bundleId: 'acme:billing', bundleVersion: '3.0.0', reason: 'digest' },
    ];
    const schedulers = outcomes.map((outcome) => ({
      start: jest.fn(async () => outcome),
      refresh: jest.fn(async () => outcome),
    }));
    createForGraph.mockImplementation(async (cfg: { providers?: Array<{ provide: symbol; useValue: unknown }> }) => {
      const provider = (cfg.providers ?? []).find((p) => typeof p.provide === 'symbol');
      const controller = provider?.useValue as { attach: (attached: (typeof schedulers)[number]) => void };
      schedulers.forEach((scheduler) => controller.attach(scheduler));
      return builtInstance(makeScope());
    });
    const edge = createEdgeMcp({ ...BASE, managed: MANAGED } as EdgeMcpConfig);
    if (!edge.scheduled) throw new Error('expected scheduled handler in managed mode');
    await edge.fetch(new Request('https://w/'), {});

    await expect(edge.scheduled({}, {})).rejects.toThrow('acme:billing@3.0.0 was not applied');
    expect(schedulers.map((scheduler) => scheduler.refresh.mock.calls.length)).toEqual([1, 1]);
  });

  it('scheduled() throws when no bundle source was attached (controller has no source)', async () => {
    // createForGraph builds a scope but the provider/controller never gets a source attached.
    mockScopeBuild(makeScope());
    const edge = createEdgeMcp({ ...BASE, managed: MANAGED } as EdgeMcpConfig);
    if (!edge.scheduled) throw new Error('expected scheduled handler in managed mode');

    await expect(edge.scheduled({}, {})).rejects.toBeInstanceOf(Error);
    await expect(edge.scheduled({}, {})).rejects.toThrow(/no bundle source attached/);
  });

  it('resolves a managed.cache factory against env into the controller', async () => {
    const store = { read: jest.fn(), write: jest.fn() };
    const cacheFactory = jest.fn(() => store);
    let controllerCache: unknown;
    createForGraph.mockImplementation(async (cfg: { providers?: Array<{ provide: symbol; useValue: unknown }> }) => {
      const provider = (cfg.providers ?? []).find((p) => typeof p.provide === 'symbol');
      controllerCache = (provider?.useValue as { cache?: unknown }).cache;
      return builtInstance(makeScope());
    });

    const edge = createEdgeMcp({
      ...BASE,
      managed: { ...MANAGED, cache: cacheFactory },
    } as unknown as EdgeMcpConfig);
    await edge.fetch(new Request('https://w/'), { ENV: 1 });

    expect(cacheFactory).toHaveBeenCalledWith({ ENV: 1 });
    expect(controllerCache).toBe(store);
  });

  /** The push replay store the controller hands the plugin, after the first request built the scope with `env`. */
  async function controllerPushReplayStore(managed: Record<string, unknown>, env: unknown) {
    let store: { claim(key: string, ttlMs: number): Promise<boolean> } | undefined;
    createForGraph.mockImplementation(async (cfg: { providers?: Array<{ provide: symbol; useValue: unknown }> }) => {
      const provider = (cfg.providers ?? []).find((p) => typeof p.provide === 'symbol');
      store = (provider?.useValue as { pushReplayStore?: typeof store }).pushReplayStore;
      return builtInstance(makeScope());
    });
    const edge = createEdgeMcp({ ...BASE, managed: { ...MANAGED, ...managed } } as unknown as EdgeMcpConfig);
    await edge.fetch(new Request('https://w/'), env);
    return store;
  }

  it('hands the plugin a push replay store on the Durable Object bound in env, named after the audience', async () => {
    const fetchClaim = jest.fn(async () => Response.json({ claimed: true }));
    const namespace = {
      idFromName: jest.fn((name: string) => `id:${name}`),
      get: jest.fn(() => ({ fetch: fetchClaim })),
    };

    const store = await controllerPushReplayStore({ enableWebhook: true }, { FRONTMCP_PUSH_REPLAY: namespace });

    await expect(store?.claim('jti-hash', 1_000)).resolves.toBe(true);
    expect(namespace.idFromName).toHaveBeenCalledWith('push-jti:acme:prod');
    expect(namespace.get).toHaveBeenCalledWith('id:push-jti:acme:prod');
  });

  it('hands the plugin a store that refuses every push when the Durable Object is not bound', async () => {
    const store = await controllerPushReplayStore({ enableWebhook: true, pushReplay: { binding: 'MY_REPLAY' } }, {});

    await expect(store?.claim('jti-hash', 1_000)).rejects.toThrow(
      'the Durable Object binding "MY_REPLAY" is not bound',
    );
  });

  it('hands the plugin no push replay store without enableWebhook', async () => {
    const store = await controllerPushReplayStore({}, { FRONTMCP_PUSH_REPLAY: {} });

    expect(store).toBeUndefined();
  });

  it('exposes the push replay Durable Object class on the module', () => {
    expect(createEdgeMcp(BASE).PushReplayDurableObject).toBe(PushReplayDurableObject);
  });

  it('passes a plain managed.cache store through unchanged', async () => {
    const store = { read: jest.fn(), write: jest.fn() };
    let controllerCache: unknown;
    createForGraph.mockImplementation(async (cfg: { providers?: Array<{ provide: symbol; useValue: unknown }> }) => {
      const provider = (cfg.providers ?? []).find((p) => typeof p.provide === 'symbol');
      controllerCache = (provider?.useValue as { cache?: unknown }).cache;
      return builtInstance(makeScope());
    });

    const edge = createEdgeMcp({
      ...BASE,
      managed: { ...MANAGED, cache: store },
    } as unknown as EdgeMcpConfig);
    await edge.fetch(new Request('https://w/'), {});

    expect(controllerCache).toBe(store);
  });
});

// ---- Durable Object scope builder ------------------------------------------

describe('createEdgeMcp — Durable Object buildScope', () => {
  it('hands the DO factory a buildScope that produces a scope via createForGraph', async () => {
    mockScopeBuild(makeScope());
    createEdgeMcp(BASE);
    const buildScope = createEdgeSessionDurableObject.mock.calls[0][0] as (env: unknown) => Promise<unknown>;
    const scope = await buildScope({ SECRET: 's' });
    expect(scope).toBeDefined();
    expect(createForGraph).toHaveBeenCalled();
  });
});

// ---- public barrel re-exports ----------------------------------------------

describe('index barrel re-exports', () => {
  const kv = {
    store: new Map<string, string>(),
    async get(key: string): Promise<string | null> {
      return this.store.has(key) ? (this.store.get(key) as string) : null;
    },
    async put(key: string, value: string): Promise<void> {
      this.store.set(key, value);
    },
  };

  it('re-exports the bundle-cache helpers from the package root', async () => {
    const cache = createKvBundleCache(kv);
    await cache.write({ a: 1 });
    expect(await cache.read()).toEqual({ a: 1 });
    expect(kvBundleCacheFromEnv('MISSING')({})).toBeUndefined();
  });

  it('re-exports the skill-index-cache helpers from the package root', async () => {
    const cache = createKvSkillIndexCache(kv);
    await cache.set('h', { v: 2 });
    expect(await cache.get('h')).toEqual({ v: 2 });
    expect(kvSkillIndexCacheFromEnv('MISSING')({})).toBeUndefined();
  });

  it('re-exports buildManagedOpenApiPluginOptions, forwarding every optional flag', () => {
    // Exercises the optional-field branches (enableWebhook / outbound /
    // bundleCacheDir) that the mapping otherwise skips.
    const opts = buildManagedOpenApiPluginOptions({
      ...MANAGED,
      enableWebhook: true,
      trustedKeys: [{ kid: 'k' }],
      outbound: { allowlist: ['api.example.com'] },
      bundleCacheDir: '/tmp/bundle',
    });
    expect((opts['source'] as Record<string, unknown>)['enableWebhook']).toBe(true);
    expect(opts['trustedKeys']).toEqual([{ kid: 'k' }]);
    expect(opts['outbound']).toEqual({ allowlist: ['api.example.com'] });
    expect(opts['bundleCacheDir']).toBe('/tmp/bundle');
  });
});
