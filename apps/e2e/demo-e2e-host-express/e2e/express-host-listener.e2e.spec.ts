// The Express host's own listener: the port it binds, its loopback names, its timeouts and its stop().
import * as http from 'node:http';
import { networkInterfaces } from 'node:os';

import { ExpressHostAdapter } from '../../../../libs/sdk/src/server/adapters/express.host.adapter';

describe('ExpressHostAdapter — derived host allow-list scope', () => {
  function checkHost(adapter: ExpressHostAdapter, host: string): number | 'allowed' {
    const validate = (adapter as unknown as { hostValidation?: (req: never, res: never, next: () => void) => void })
      .hostValidation;
    if (!validate) return 'allowed';

    let status: number | 'allowed' = 'allowed';
    const res = { status: (code: number) => ({ json: () => (status = code) }) };
    validate({ headers: { host } } as never, res as never, () => undefined);
    return status;
  }

  it('derives from the port the OS assigned, not the requested 0', async () => {
    // `port: 0` asks the OS to pick. Deriving before `listen()` sees only the
    // literal 0, which `deriveAllowedHosts` reads as "no port" — the allow-list
    // is then port-less loopback names while every real `Host` carries the
    // assigned port, so enforcement 403s the whole server.
    const opened: http.Server[] = [];
    const realCreateServer = http.createServer.bind(http);
    const spy = jest.spyOn(http, 'createServer').mockImplementation(((...args: never[]) => {
      const server = (realCreateServer as (...a: never[]) => http.Server)(...args);
      opened.push(server);
      return server;
    }) as never);

    try {
      const adapter = new ExpressHostAdapter();
      await adapter.start(0, '127.0.0.1');

      const address = opened[0]?.address();
      const assignedPort = typeof address === 'object' && address ? address.port : 0;
      expect(assignedPort).toBeGreaterThan(0);

      expect(checkHost(adapter, `127.0.0.1:${assignedPort}`)).toBe('allowed');
      expect(checkHost(adapter, `localhost:${assignedPort}`)).toBe('allowed');
      expect(checkHost(adapter, 'evil.attacker.example')).toBe(403);
    } finally {
      spy.mockRestore();
      await Promise.all(opened.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    }
  });

  it('derives for the port of the next start when stop() cancels one', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const adapter = new ExpressHostAdapter();
    const internals = adapter as unknown as {
      enableDerivedHostValidation(...args: unknown[]): void;
      listener: { server?: http.Server };
    };
    const enable = internals.enableDerivedHostValidation.bind(adapter);
    jest.spyOn(internals, 'enableDerivedHostValidation').mockImplementationOnce((...args: unknown[]) => {
      enable(...args);
      void adapter.stop(0);
    });
    try {
      await adapter.start(0, '127.0.0.1');
      await adapter.start(0, '127.0.0.1');

      const { port } = internals.listener.server?.address() as import('node:net').AddressInfo;
      expect(checkHost(adapter, `127.0.0.1:${port}`)).toBe('allowed');
    } finally {
      await adapter.stop(0);
      log.mockRestore();
    }
  });
});

describe('ExpressHostAdapter.start() bind fallback', () => {
  it('listens on loopback when called without an address', async () => {
    const opened: http.Server[] = [];
    const realCreateServer = http.createServer.bind(http);
    const spy = jest.spyOn(http, 'createServer').mockImplementation(((...args: never[]) => {
      const created = (realCreateServer as (...a: never[]) => http.Server)(...args);
      opened.push(created);
      return created;
    }) as never);
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const adapter = new ExpressHostAdapter();
      await adapter.start(0);

      expect((opened[0].address() as import('node:net').AddressInfo).address).toBe('127.0.0.1');
      await adapter.stop(0);
    } finally {
      spy.mockRestore();
      log.mockRestore();
    }
  });
});

describe('ExpressHostAdapter.stop() (#712)', () => {
  async function startAdapter(): Promise<{ adapter: ExpressHostAdapter; server: http.Server }> {
    const opened: http.Server[] = [];
    const realCreateServer = http.createServer.bind(http);
    const spy = jest.spyOn(http, 'createServer').mockImplementation(((...args: never[]) => {
      const created = (realCreateServer as (...a: never[]) => http.Server)(...args);
      opened.push(created);
      return created;
    }) as never);
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const adapter = new ExpressHostAdapter();
      await adapter.start(0, '127.0.0.1');
      return { adapter, server: opened[0] };
    } finally {
      spy.mockRestore();
      log.mockRestore();
    }
  }

  it('stops listening and closes a connection still open once the drain time is up', async () => {
    const { adapter, server } = await startAdapter();
    const { port } = server.address() as import('node:net').AddressInfo;
    const net = await import('node:net');
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => undefined);
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));

    await adapter.stop(20);
    await closed;

    expect(server.listening).toBe(false);
  });
});

describe('ExpressHostAdapter request timeouts', () => {
  async function startAdapter(
    options?: ConstructorParameters<typeof ExpressHostAdapter>[0],
  ): Promise<{ adapter: ExpressHostAdapter; server: http.Server }> {
    const opened: http.Server[] = [];
    const realCreateServer = http.createServer.bind(http);
    const spy = jest.spyOn(http, 'createServer').mockImplementation(((...args: never[]) => {
      const created = (realCreateServer as (...a: never[]) => http.Server)(...args);
      opened.push(created);
      return created;
    }) as never);
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const adapter = new ExpressHostAdapter(options);
      await adapter.start(0, '127.0.0.1');
      return { adapter, server: opened[0] };
    } finally {
      spy.mockRestore();
      log.mockRestore();
    }
  }

  it('waits 60 seconds for the headers and 300 seconds for a whole request by default', async () => {
    const { adapter, server } = await startAdapter();

    expect({ headersTimeout: server.headersTimeout, requestTimeout: server.requestTimeout }).toEqual({
      headersTimeout: 60_000,
      requestTimeout: 300_000,
    });
    await adapter.stop(0);
  });

  it('takes headersTimeout and requestTimeout from its options, 0 included', async () => {
    const { adapter, server } = await startAdapter({ headersTimeout: 10_000, requestTimeout: 0 });

    expect({ headersTimeout: server.headersTimeout, requestTimeout: server.requestTimeout }).toEqual({
      headersTimeout: 10_000,
      requestTimeout: 0,
    });
    await adapter.stop(0);
  });

  it.each<[{ headersTimeout?: number; requestTimeout?: number }, number]>([
    [{ requestTimeout: 30_000 }, 30_000],
    [{ headersTimeout: 45_000, requestTimeout: 30_000 }, 30_000],
    [{ headersTimeout: 400_000 }, 300_000],
    [{ headersTimeout: 20_000, requestTimeout: 30_000 }, 20_000],
  ])('waits for the headers no longer than for the whole request with %o', async (options, headersTimeout) => {
    const { adapter, server } = await startAdapter(options);

    expect(server.headersTimeout).toBe(headersTimeout);
    expect(server.requestTimeout).toBe(options.requestTimeout ?? 300_000);
    await adapter.stop(0);
  });
});

describe('ExpressHostAdapter — both loopback addresses of the port', () => {
  const hasIpv6Loopback = Object.values(networkInterfaces())
    .flat()
    .some((address) => address?.address === '::1');
  const withIpv6 = hasIpv6Loopback ? it : it.skip;

  function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
      const probe = http.createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const { port } = probe.address() as import('node:net').AddressInfo;
        probe.close(() => resolve(port));
      });
    });
  }

  function listenOn(address: string, port: number): Promise<http.Server | undefined> {
    return new Promise((resolve) => {
      const server = http.createServer((_req, res) => res.end('another process'));
      server.once('error', () => resolve(undefined));
      server.listen(port, address, () => resolve(server));
    });
  }

  function hostStatus(adapter: ExpressHostAdapter, host: string): number | 'allowed' {
    const validate = (adapter as unknown as { hostValidation?: (req: never, res: never, next: () => void) => void })
      .hostValidation;
    let status: number | 'allowed' = 'allowed';
    validate?.(
      { headers: { host } } as never,
      { status: (code: number) => ({ json: () => (status = code) }) } as never,
      () => undefined,
    );
    return status;
  }

  async function started(port: number): Promise<ExpressHostAdapter> {
    const adapter = new ExpressHostAdapter();
    adapter.registerRoute('GET', '/', (_req, res) => res.status(200).json({ server: 'this one' }));
    await adapter.start(port, '127.0.0.1');
    return adapter;
  }

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  withIpv6('listens on [::1] at its port too, so no other process can, and answers there', async () => {
    const port = await freePort();
    const adapter = await started(port);
    let competing: http.Server | undefined;
    try {
      competing = await listenOn('::1', port);
      expect(competing).toBeUndefined();
      const answer = await fetch(`http://[::1]:${port}/`);
      expect(await answer.json()).toEqual({ server: 'this one' });
      expect(adapter.loopbackNames()).toEqual(['localhost', '127.0.0.1', '[::1]']);
      expect(hostStatus(adapter, `localhost:${port}`)).toBe('allowed');
    } finally {
      competing?.close();
      await adapter.stop(0);
    }
    const other = await listenOn('::1', port);
    expect(other).toBeDefined();
    other?.close();
  });

  withIpv6('answers only under 127.0.0.1 when another process holds [::1] at its port, and says so', async () => {
    const port = await freePort();
    const other = await listenOn('::1', port);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const adapter = await started(port);
    try {
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`http://127.0.0.1:${port} only`));
      expect(adapter.loopbackNames()).toEqual(['127.0.0.1']);
      expect(hostStatus(adapter, `127.0.0.1:${port}`)).toBe('allowed');
      expect(hostStatus(adapter, `localhost:${port}`)).toBe(403);
      expect(hostStatus(adapter, `[::1]:${port}`)).toBe(403);
    } finally {
      await adapter.stop(0);
      other?.close();
    }
  });

  /** An adapter whose listener on the other loopback address fails with `code`, as the OS answers it. */
  function failingPartner(code: string): ExpressHostAdapter {
    const adapter = new ExpressHostAdapter();
    const internals = adapter as unknown as { createHttpServer(): http.Server };
    const create = internals.createHttpServer.bind(adapter);
    let created = 0;
    jest.spyOn(internals, 'createHttpServer').mockImplementation(() => {
      const server = create();
      if (++created === 2) {
        server.listen = (() => {
          process.nextTick(() => server.emit('error', Object.assign(new Error(code), { code })));
          return server;
        }) as never;
      }
      return server;
    });
    return adapter;
  }

  it.each([
    ['EADDRNOTAVAIL', ['localhost', '127.0.0.1', '[::1]']],
    ['EAFNOSUPPORT', ['localhost', '127.0.0.1', '[::1]']],
    ['EACCES', ['127.0.0.1']],
    ['EADDRINUSE', ['127.0.0.1']],
  ])('answers under every loopback name only when the other address does not exist (%s)', async (code, names) => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const adapter = failingPartner(code);
    await adapter.start(await freePort(), '127.0.0.1');

    expect(adapter.loopbackNames()).toEqual(names);
    await adapter.stop(0);
  });

  it('closes the listener on the other address, and publishes no names, when stopped while that one binds', async () => {
    const adapter = new ExpressHostAdapter();
    const internals = adapter as unknown as { createHttpServer(): http.Server };
    const create = internals.createHttpServer.bind(adapter);
    const servers: http.Server[] = [];
    let stopping: Promise<void> | undefined;
    jest.spyOn(internals, 'createHttpServer').mockImplementation(() => {
      const server = create();
      servers.push(server);
      if (servers.length === 2) {
        const listen = server.listen.bind(server);
        server.listen = ((...args: unknown[]) => {
          stopping = adapter.stop(0);
          return listen(...(args as Parameters<typeof listen>));
        }) as never;
      }
      return server;
    });

    await adapter.start(await freePort(), '127.0.0.1');
    await stopping;

    expect(servers.map((server) => server.listening)).toEqual([false, false]);
    expect(adapter.loopbackNames()).toBeUndefined();
  });
});
