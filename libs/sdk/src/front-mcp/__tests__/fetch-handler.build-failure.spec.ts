/**
 * On an edge isolate `createFetchHandler()` builds the server on its first request. Before, only a
 * recognized misconfiguration (a missing secret, a startup check) was answered: any other build
 * failure (an invalid config, a remote that refused the connection, a package that failed to load)
 * was thrown out of the handler, so the platform answered its own opaque 500, and every later
 * request built the server again.
 *
 * Every build failure is now answered: a configuration fault as 500 `server_misconfigured`,
 * anything else as 503 `server_unavailable` with `Retry-After`, without the error's message. A
 * failed build is kept and refuses requests until its retry delay passes; the first request after
 * it tries again, so a transient failure recovers.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { createRequestStore, MemoryStorageAdapter, runCancellable } from '@frontmcp/utils';

import {
  Adapter,
  App,
  AsyncProvider,
  DynamicAdapter,
  DynamicPlugin,
  LogLevel,
  Plugin,
  ProviderScope,
  Tool,
  ToolContext,
  type FrontMcpAdapterResponse,
  type FrontMcpConfigInput,
} from '../../common';
import { MemoryFileStorage } from '../../files/memory-file-storage';
import { createDeferredServerBuild } from '../../transport/web-fetch-handler';
import { FrontMcpInstance } from '../front-mcp';

// The first case starts a server whose code is not compiled yet
jest.setTimeout(30_000);

@Tool({ name: 'lookup', inputSchema: {} })
class LookupTool extends ToolContext {
  async execute() {
    return { ok: true };
  }
}

/** Connects to a remote at startup; `refuse` decides whether the remote answers. */
const remote = { refuse: true, connects: 0 };

class RemoteClient {}

@App({
  id: 'desk',
  name: 'Desk',
  tools: [LookupTool],
  providers: [
    {
      name: 'remote-client',
      provide: RemoteClient,
      scope: ProviderScope.GLOBAL,
      inject: () => [] as const,
      useFactory: async () => {
        remote.connects++;
        if (remote.refuse) throw new Error('connect ECONNREFUSED 10.0.0.7:5432 (secret-host.internal)');
        return new RemoteClient();
      },
    },
  ],
})
class DeskApp {}

interface LedgerOptions {
  currency: string;
}

/** Validates its options where it is constructed, as the published plugins do. */
@Plugin({ name: 'ledger' })
class LedgerPlugin extends DynamicPlugin<LedgerOptions> {
  readonly options: LedgerOptions;

  constructor(options: LedgerOptions) {
    super();
    this.options = z.object({ currency: z.string() }).parse(options);
  }
}

interface RatesOptions {
  name: string;
  currencies: string[];
}

/** Validates its options when the server builds it, in `fetch()`. */
@Adapter({ name: 'rates' })
class RatesAdapter extends DynamicAdapter<RatesOptions> {
  options: RatesOptions;

  constructor(options: RatesOptions) {
    super();
    this.options = options;
  }

  async fetch(): Promise<FrontMcpAdapterResponse> {
    z.object({ currencies: z.array(z.string()) }).parse(this.options);
    return {};
  }
}

const config: FrontMcpConfigInput = {
  info: { name: 'fetch-build-failure', version: '1.0.0' },
  apps: [DeskApp],
  logging: { level: LogLevel.Off },
};

/** Creates the handler as module code on an edge isolate does; the first request comes after. */
async function createOnEdge(input: FrontMcpConfigInput) {
  const globals = globalThis as Record<string, unknown>;
  globals['EdgeRuntime'] = 'edge-runtime';
  try {
    return await FrontMcpInstance.createFetchHandler(input);
  } finally {
    delete globals['EdgeRuntime'];
  }
}

function initialize(): Request {
  return new Request('https://desk.example.com/', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1.0.0' } },
    }),
  });
}

async function answer(response: Response) {
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // not JSON
  }
  return { status: response.status, retryAfter: response.headers.get('retry-after'), body, text };
}

describe('createFetchHandler() on an edge isolate: a server that fails to build', () => {
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  it('answers 503 server_unavailable, waits before building again, and recovers', async () => {
    Object.assign(remote, { refuse: true, connects: 0 });
    const handler = await createOnEdge(config);

    const first = await answer(await handler(initialize()));
    const second = await answer(await handler(initialize()));

    expect(
      [first, second].map(({ status, retryAfter, body }) => ({ status, retryAfter: !!retryAfter, ...body })),
    ).toEqual(
      [first, second].map(() => ({
        status: 503,
        retryAfter: true,
        error: 'server_unavailable',
        code: 'SERVER_START_FAILED',
        message: expect.stringContaining('Retry-After'),
      })),
    );
    // The request refused within the retry delay didn't build the server again.
    expect(remote.connects).toBe(1);
    // The error itself, which names an internal host, is not echoed.
    expect(first.text).not.toContain('secret-host.internal');

    // The remote comes back; the first request after the delay builds the server.
    remote.refuse = false;
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const recovered = await handler(initialize());

    expect(recovered.status).toBe(200);
    expect(remote.connects).toBe(2);
  });

  it('answers 500 server_misconfigured with CONFIG_INVALID for a config the schema refuses', async () => {
    const invalid = { ...config, info: { name: 42, version: '1.0.0' } } as unknown as FrontMcpConfigInput;
    const handler = await createOnEdge(invalid);

    const { status, body } = await answer(await handler(initialize()));

    expect({ status, error: body['error'], code: body['code'] }).toEqual({
      status: 500,
      error: 'server_misconfigured',
      code: 'CONFIG_INVALID',
    });
    const startLog = consoleError.mock.calls.find(([message]) => String(message).includes('failed to start'));
    expect(String(startLog?.[0])).toMatch(/Invalid configuration: info\.name: .+/);
  });

  it('answers 500 server_misconfigured with CONFIG_INVALID for options a plugin refuses', async () => {
    const refusedOptions = { currency: 42 } as unknown as LedgerOptions;
    const handler = await createOnEdge({
      ...config,
      plugins: [LedgerPlugin.init({ useFactory: () => refusedOptions })],
    });

    const { status, body } = await answer(await handler(initialize()));

    expect({ status, error: body['error'], code: body['code'] }).toEqual({
      status: 500,
      error: 'server_misconfigured',
      code: 'CONFIG_INVALID',
    });
  });

  it('answers 500 server_misconfigured with CONFIG_INVALID for options an adapter refuses while it is built', async () => {
    const refusedOptions = { name: 'rates', currencies: 'EUR' } as unknown as RatesOptions;
    const handler = await createOnEdge({ ...config, adapters: [RatesAdapter.init(refusedOptions)] });

    const { status, body } = await answer(await handler(initialize()));

    expect({ status, error: body['error'], code: body['code'] }).toEqual({
      status: 500,
      error: 'server_misconfigured',
      code: 'CONFIG_INVALID',
    });
  });
});

describe('createDeferredServerBuild', () => {
  it('keeps a failure for 1 s, doubling to 60 s, and forgets it after a successful build', async () => {
    let clock = 0;
    let fail = true;
    let builds = 0;
    const onFailure = jest.fn();
    const server = createDeferredServerBuild(
      async () => {
        builds++;
        if (fail) throw new Error('down');
        return 'built';
      },
      { now: () => clock, onFailure },
    );
    const settle = (arg: void) =>
      server.get(arg).then(
        (value) => value,
        (error: Error) => `refused: ${error.message}`,
      );

    expect(server.retryAfterSeconds()).toBe(0);
    expect(await settle()).toBe('refused: down');
    expect(server.retryAfterSeconds()).toBe(1);
    clock = 999;
    expect(await settle()).toBe('refused: down');
    expect(builds).toBe(1);

    clock = 1000;
    expect(await settle()).toBe('refused: down');
    expect(builds).toBe(2);
    expect(server.retryAfterSeconds()).toBe(2);

    const delays: number[] = [];
    for (let i = 0; i < 8; i++) {
      clock += server.retryAfterSeconds() * 1000;
      await settle();
      delays.push(server.retryAfterSeconds());
    }
    expect(delays).toEqual([4, 8, 16, 32, 60, 60, 60, 60]);
    expect(onFailure).toHaveBeenCalledTimes(builds);

    fail = false;
    clock += 60_000;
    expect(await settle()).toBe('built');
    expect(server.retryAfterSeconds()).toBe(0);
    expect(await settle()).toBe('built');
    expect(builds).toBe(11);
  });

  it('shares one build among requests that arrive while it runs', async () => {
    let builds = 0;
    let release: () => void = () => undefined;
    const server = createDeferredServerBuild(async () => {
      builds++;
      await new Promise<void>((resolve) => (release = resolve));
      return 'built';
    });

    const both = Promise.all([server.get(), server.get()]);
    release();

    expect(await both).toEqual(['built', 'built']);
    expect(builds).toBe(1);
  });

  it('builds outside the request that came first, and tells onFailure there', async () => {
    const request = createRequestStore<string>();
    const ranIn: Array<string | undefined> = [];
    const note = () => void ranIn.push(request.getStore());
    const server = createDeferredServerBuild(
      async () => {
        note();
        await Promise.resolve();
        note();
        throw new Error('down');
      },
      { onFailure: note },
    );

    await expect(request.run('first', () => server.get())).rejects.toThrow('down');

    expect(ranIn).toEqual([undefined, undefined, undefined]);
  });

  describe('should a request that still builds ever be taken for gone', () => {
    const globals = globalThis as Record<string, unknown>;

    beforeEach(() => {
      globals['EdgeRuntime'] = 'edge-runtime';
      jest.useFakeTimers();
    });

    afterEach(() => {
      delete globals['EdgeRuntime'];
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    /** Two requests, the second of which starts a build beside the first one's, whose signs of life are taken away. */
    async function twoBuilds() {
      const builds: Array<{ end: (value: string) => void; fail: (error: Error) => void }> = [];
      const onFailure = jest.fn();
      const server = createDeferredServerBuild<string>(() => new Promise((end, fail) => builds.push({ end, fail })), {
        onFailure,
      });
      const get = () => runCancellable({}, () => server.get());
      takeSignsOfLife();
      const first = get();
      const second = get();
      await jest.advanceTimersByTimeAsync(3_000);
      expect(builds).toHaveLength(2);
      return { server, builds, onFailure, get, first, second };
    }

    it('serves everyone with the server that is ready first', async () => {
      const { builds, get, first, second } = await twoBuilds();

      builds[1].end('kept');
      await expect(second).resolves.toBe('kept');
      builds[0].end('extra');

      await expect(first).resolves.toBe('kept');
      await expect(get()).resolves.toBe('kept');
    });

    it('serves with the server it has when the other build fails', async () => {
      const { server, builds, onFailure, get, first, second } = await twoBuilds();

      builds[0].end('kept');
      await expect(first).resolves.toBe('kept');
      builds[1].fail(new Error('down'));

      await expect(second).resolves.toBe('kept');
      await expect(get()).resolves.toBe('kept');
      expect(onFailure).not.toHaveBeenCalled();
      expect(server.retryAfterSeconds()).toBe(0);
    });

    it('serves with the build that still runs when the other one fails first', async () => {
      const { builds, get, first, second } = await twoBuilds();

      builds[0].fail(new Error('down'));
      await expect(first).rejects.toThrow('down');
      const third = get();
      builds[1].end('kept');

      await expect(Promise.all([second, third])).resolves.toEqual(['kept', 'kept']);
      expect(builds).toHaveLength(2);
    });

    it('builds no more once one of them is ready', async () => {
      const { server, builds, first } = await twoBuilds();
      builds[0].end('kept');
      await first;

      await expect(runCancellable({}, () => server.get())).resolves.toBe('kept');

      expect(builds).toHaveLength(2);
    });

    it('builds no more for a request that waited for the other build', async () => {
      const builds: Array<(value: string) => void> = [];
      const server = createDeferredServerBuild<string>(() => new Promise((end) => builds.push(end)));
      const get = () => runCancellable({}, () => server.get());
      takeSignsOfLife();
      void get();
      const second = get();
      await jest.advanceTimersByTimeAsync(500);
      const third = get();
      await jest.advanceTimersByTimeAsync(2_500);

      builds[1]('kept');
      await expect(second).resolves.toBe('kept');
      await jest.advanceTimersByTimeAsync(500);

      await expect(third).resolves.toBe('kept');
      expect(builds).toHaveLength(2);
    });

    it('leaves a given token store, file storage and provider open for the server that is kept', async () => {
      jest.useRealTimers();
      const adapter = new MemoryStorageAdapter();
      const storage = new MemoryFileStorage();
      const disconnect = jest.spyOn(adapter, 'disconnect');
      const dispose = jest.spyOn(storage, 'dispose');
      const onShutdown = jest.fn();
      const closed = () => [disconnect, dispose, onShutdown].map((close) => close.mock.calls.length);
      const release: Array<() => void> = [];
      const given: FrontMcpConfigInput = {
        ...config,
        apps: [],
        tools: [LookupTool],
        auth: { mode: 'local', tokenStorage: { adapter } },
        files: { storage },
        providers: [
          { name: 'connection', provide: Symbol('connection'), useValue: { onShutdown } },
          AsyncProvider({
            name: 'catalog',
            provide: Symbol('catalog'),
            useFactory: () => new Promise<object>((resolve) => release.push(() => resolve({}))),
          }),
        ],
      };
      const handler = await FrontMcpInstance.createFetchHandler(given);
      const send = async () => (await handler(initialize())).status;

      takeSignsOfLife();
      const first = send();
      while (release.length < 1) await new Promise((resolve) => setTimeout(resolve, 20));
      const second = send();
      while (release.length < 2) await new Promise((resolve) => setTimeout(resolve, 20));
      release[1]();
      const keptStatus = await second;
      release[0]();
      const statuses = [await first, keptStatus, await send()];

      expect(statuses).toEqual([statuses[2], statuses[2], statuses[2]]);
      expect(closed()).toEqual([0, 0, 0]);
      // The same server alone closes all three
      release.length = 0;
      const alone = FrontMcpInstance.createForGraph(given);
      while (release.length < 1) await new Promise((resolve) => setTimeout(resolve, 20));
      release[0]();
      await (await alone).shutdown();
      expect(closed()).toEqual([1, 1, 1]);
    }, 20_000);
  });
});

describe('createFetchHandler() whose start fails after the server was built', () => {
  it('closes what the server opened', async () => {
    const onShutdown = jest.fn();

    await expect(
      FrontMcpInstance.createFetchHandler({
        ...config,
        apps: [],
        tools: [LookupTool],
        providers: [{ name: 'connection', provide: Symbol('connection'), useValue: { onShutdown } }],
        metrics: { enabled: true, auth: 'token', tokenEnv: 'UNSET_TOKEN' },
      }),
    ).rejects.toThrow('UNSET_TOKEN');

    expect(onShutdown).toHaveBeenCalledTimes(1);
  });
});

/** The next timer that repeats, a request's sign that it still runs, is never set. */
function takeSignsOfLife(): void {
  jest.spyOn(globalThis, 'setInterval').mockReturnValueOnce({} as ReturnType<typeof setInterval>);
}
