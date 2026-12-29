/**
 * The clock of a Cloudflare Worker. Each server here is one isolate with a clock of its own, and all share the bindings:
 * the platform may call any of them, late, twice, or two at once.
 */
import 'reflect-metadata';

import { setWorkerBindings } from '@frontmcp/utils';

import { createTestWorkerBindings } from '../../__test-utils__/helpers/cloudflare-stores.helpers';
import {
  App,
  Duty,
  FrontMcpLogger,
  LogLevel,
  Provider,
  type DutyRunContext,
  type FrontMcpConfigInput,
} from '../../common';
import { FrontMcpContextStorage } from '../../context/frontmcp-context-storage';
import { FrontMcpInstance, type GraphHostOptions } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';
import { ServerClock, type ServerClockOptions } from '../server-clock';

jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual('@frontmcp/utils');
  const getRuntimeContext = () => ({ ...actual.getRuntimeContext(), runtime: 'edge', deployment: 'serverless' });
  return { ...actual, getRuntimeContext, isEdgeRuntime: () => true };
});

// The first case starts a server whose code is not compiled yet
jest.setTimeout(30_000);

const MINUTE_MS = 60_000;

async function until(isTrue: () => boolean): Promise<void> {
  while (!isTrue()) await new Promise((resolve) => setTimeout(resolve, 5));
}
const NOON = Date.parse('2027-03-01T12:00:05Z');

const runs: string[] = [];
let sweeping: (context: DutyRunContext) => Promise<void> | void = () => undefined;

@Duty({ name: 'sweep', every: 5 * MINUTE_MS, scope: 'machine' })
class SweepDuty {
  run(context: DutyRunContext) {
    runs.push('sweep');
    return sweeping(context);
  }
}

@Duty({ name: 'report', cron: '0 * * * *', timezone: 'UTC', scope: 'cluster' })
class ReportDuty {
  run() {
    runs.push('report');
  }
}

@App({ id: 'desk', name: 'Desk', providers: [SweepDuty, ReportDuty] })
class DeskApp {}

@Duty({ name: 'restock', every: 5 * MINUTE_MS, scope: 'machine' })
class RestockDuty {
  run() {
    runs.push('restock');
  }
}

@App({ id: 'shop', name: 'Shop', providers: [RestockDuty] })
class ShopApp {}

@App({ id: 'shop', name: 'Shop', providers: [RestockDuty], standalone: true })
class StandaloneShopApp {}

describe.each(['cloudflare-d1', 'cloudflare-durable-object'] as const)('the clock of a Worker on %s', (type) => {
  const servers: FrontMcpInstance[] = [];
  let now: number;

  beforeEach(() => {
    setWorkerBindings(createTestWorkerBindings());
    runs.length = 0;
    sweeping = () => undefined;
    now = NOON;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const server of servers.splice(0)) await server.shutdown();
    setWorkerBindings({});
  });

  async function startIsolate(
    config: Partial<FrontMcpConfigInput> = {},
    clock = new ServerClock({ store: { type } }),
    host: GraphHostOptions = {},
  ) {
    const server = await FrontMcpInstance.createForGraph(
      {
        info: { name: 'desk', version: '1.0.0' },
        apps: [DeskApp],
        logging: { level: LogLevel.Off },
        ...config,
      } as FrontMcpConfigInput,
      { clock, ...host },
    );
    servers.push(server);
    await server.emitProvidersReady();
    return { clock, server, scope: server.getPrimaryScope() as Scope };
  }

  const at = (clock: ServerClock, time: number, env: unknown = {}) => {
    now = time;
    return clock.tick(env);
  };

  it('runs a duty once in its interval, whichever isolates tick, how often, and how late', async () => {
    const [first, second] = [(await startIsolate()).clock, (await startIsolate()).clock];

    await Promise.all([at(first, NOON), at(second, NOON)]);
    await at(first, NOON + 1_000);
    await at(second, NOON + 4 * MINUTE_MS);
    expect(runs).toEqual(['sweep']);

    // Four seconds early, as ticks do not come at the same second of each minute
    await at(second, NOON + 5 * MINUTE_MS - 4_000);
    expect(runs).toEqual(['sweep', 'sweep']);
    await at(first, NOON + 27 * MINUTE_MS);
    expect(runs).toEqual(['sweep', 'sweep', 'sweep']);
  });

  it('runs the duties of each server that shares the store', async () => {
    const { clock } = await startIsolate();
    const { clock: clockOfOther } = await startIsolate({ info: { name: 'other', version: '1.0.0' } });

    await Promise.all([at(clock, NOON), at(clockOfOther, NOON)]);

    expect(runs).toEqual(['sweep', 'sweep']);
  });

  it('runs a cron duty at its times, and once for those that passed without a tick', async () => {
    const [first, second] = [(await startIsolate()).clock, (await startIsolate()).clock];
    const reports = () => runs.filter((name) => name === 'report').length;

    await at(first, NOON);
    await at(second, NOON + 54 * MINUTE_MS);
    expect(reports()).toBe(0);
    await Promise.all([at(first, NOON + 60 * MINUTE_MS), at(second, NOON + 60 * MINUTE_MS)]);
    expect(reports()).toBe(1);
    await at(second, NOON + 5 * 60 * MINUTE_MS);
    await at(first, NOON + 5 * 60 * MINUTE_MS + 1_000);
    expect(reports()).toBe(2);
  });

  it.each([
    ['each app of `splitByApp`', { splitByApp: true, apps: [DeskApp, ShopApp] }],
    ['a standalone app beside the others', { apps: [DeskApp, StandaloneShopApp] }],
  ])('does the work of %s', async (_label, config) => {
    const { clock } = await startIsolate(config as Partial<FrontMcpConfigInput>);

    await at(clock, NOON);

    expect([...runs].sort()).toEqual(['restock', 'sweep']);
  });

  it('is over once the hub has the changes that its work announced', async () => {
    let takeIt: () => void = () => undefined;
    const isTaken = new Promise<void>((resolve) => (takeIt = resolve));
    const publish = jest.fn(() => isTaken);
    const changeHub = { assertReady: () => undefined, publish, listen: jest.fn() };
    const { clock, scope } = await startIsolate({}, undefined, { changeHub });
    sweeping = () => scope.resources.notifyContentChanged('desk://board');
    let isOver = false;

    const ticking = at(clock, NOON).then(() => (isOver = true));
    await until(() => publish.mock.calls.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(isOver).toBe(false);

    takeIt();
    await ticking;
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("gives a duty the platform's bindings, and no caller", async () => {
    const { clock } = await startIsolate();
    const env = { MAIL: { send: () => undefined } };
    const seen: Array<{ env: unknown; user: unknown }> = [];
    sweeping = () => {
      const context = new FrontMcpContextStorage().getStore();
      seen.push({ env: context?.platformEnv, user: context?.authInfo.user });
    };

    await at(clock, NOON, env);

    expect(seen).toEqual([{ env, user: undefined }]);
  });

  it('does the other work when some fails, logs why, and then fails the tick for the platform', async () => {
    const { clock, scope } = await startIsolate();
    const errors: string[] = [];
    const logger = scope.providers.get(FrontMcpLogger);
    jest.spyOn(logger.constructor.prototype, 'error').mockImplementation((message: unknown) => {
      errors.push(String(message));
    });
    await at(clock, NOON - 60 * MINUTE_MS);
    runs.length = 0;
    sweeping = () => Promise.reject(new Error('the disk is full'));

    await expect(at(clock, NOON)).rejects.toThrow('Some work of the clock failed: Duty "sweep"');

    expect(runs.sort()).toEqual(['report', 'sweep']);
    expect(errors).toEqual(['Duty "sweep" failed: the disk is full']);
  });

  it('shows the last tick in /readyz', async () => {
    const { clock, scope } = await startIsolate();
    const shown = async () => (await scope.healthService?.getReadyz())?.probes?.['clock'];

    await expect(shown()).resolves.toMatchObject({ status: 'healthy', details: { lastTickAt: null } });
    await at(clock, NOON);

    await expect(shown()).resolves.toMatchObject({ details: { lastTickAt: expect.any(String) } });
  });

  it('tells a duty that still runs to stop when the server is shut down, and waits for it', async () => {
    const { clock, server } = await startIsolate();
    const said: string[] = [];
    sweeping = ({ signal }) =>
      new Promise<void>((resolve) => {
        said.push('runs');
        signal.addEventListener('abort', () => {
          said.push('is told');
          setTimeout(() => {
            said.push('ended');
            resolve();
          }, 20);
        });
      });

    const ticking = at(clock, NOON);
    while (said.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    await server.shutdown();
    said.push('shut down');
    await ticking;

    expect(said).toEqual(['runs', 'is told', 'ended', 'shut down']);
  });

  it('does nothing more for a server that was shut down', async () => {
    const { clock } = await startIsolate({ jobs: { enabled: true, store: { type } } });
    for (const server of servers.splice(0)) await server.shutdown();

    await at(clock, NOON);

    expect(runs).toEqual([]);
  });

  it('builds the server first where its first request would, and does no work of a build that failed', async () => {
    const clock = new ServerClock({ store: { type } });
    const work = jest.fn(async () => undefined);
    clock.forBuild().add({ label: 'of a build that failed', run: work });
    clock.buildServer = async () => {
      const build = clock.forBuild();
      build.add({ label: 'of the server', run: work });
      build.startServing([]);
      build.startServing([]);
    };

    await clock.tick({});

    expect(work).toHaveBeenCalledTimes(1);
  });

  it('goes on for the server that is kept when an isolate built two, whichever was first', async () => {
    const clock = new ServerClock({ store: { type } });
    const [first, second] = [await startIsolate({}, clock), await startIsolate({}, clock)];
    await second.server.shutdown();
    await at(clock, NOON);
    expect(runs).toEqual(['sweep']);

    await startIsolate({}, clock);
    await first.server.shutdown();
    await at(clock, NOON + 5 * MINUTE_MS);

    expect(runs).toEqual(['sweep', 'sweep']);
  });

  describe('a duty that is one object for every build in an isolate', () => {
    const sharedDuty = new SweepDuty();
    let isCatalogThere = true;

    @Provider({ name: 'catalog' })
    class Catalog {
      onBootstrap() {
        if (!isCatalogThere) throw new Error('the catalog is not there yet');
      }
    }

    @App({ id: 'shared', name: 'Shared', providers: [{ provide: SweepDuty, useValue: sharedDuty }, Catalog] })
    class SharedDutyApp {}

    const apps = [SharedDutyApp];

    it('runs once the server was built after a first start that failed', async () => {
      const clock = new ServerClock({ store: { type } });
      isCatalogThere = false;
      await expect(startIsolate({ apps }, clock)).rejects.toThrow('the catalog is not there yet');
      isCatalogThere = true;

      await startIsolate({ apps }, clock);
      await at(clock, NOON);

      expect(runs).toEqual(['sweep']);
    });

    it('runs beside a server on a clock that never ticks, and after the end of that one', async () => {
      const session = await startIsolate({ apps });
      const { clock } = await startIsolate({ apps });

      await at(clock, NOON);
      await session.server.shutdown();
      await at(clock, NOON + 5 * MINUTE_MS);

      expect(runs).toEqual(['sweep', 'sweep']);
    });
  });

  it('stops the start without the binding of its store, or with one of another kind, and says what to write', async () => {
    const binding = type === 'cloudflare-d1' ? 'FRONTMCP_DB' : 'FRONTMCP_STORE';

    setWorkerBindings({});
    await expect(startIsolate()).rejects.toThrow(
      `clock.store.type is '${type}', but the Worker has no binding "${binding}"`,
    );
    setWorkerBindings({ [binding]: { get: async () => null, put: async () => undefined } });
    await expect(startIsolate()).rejects.toThrow(
      `clock.store.type is '${type}', but the Worker's binding "${binding}" is of another kind. Declare it in wrangler.toml`,
    );
  });
});

describe('the options of a clock', () => {
  it.each([
    [{}, "clock.store.type must be 'cloudflare-d1' or 'cloudflare-durable-object'"],
    [{ type: 'redis', redis: { host: 'cache' } }, "clock.store.type must be 'cloudflare-d1'"],
    [{ type: 'memory' }, "clock.store.type must be 'cloudflare-d1' or 'cloudflare-durable-object'"],
    [undefined, "clock.store.type must be 'cloudflare-d1' or 'cloudflare-durable-object'"],
    [{ type: 'cloudflare-kv' }, 'Cloudflare KV has no compare-and-set'],
    [{ type: 'cloudflare-d1', databse: 'x' }, 'clock.store has no key "databse"'],
  ])('refuse the store %j', (store, message) => {
    expect(() => new ServerClock({ store } as unknown as ServerClockOptions)).toThrow(message);
  });
});
