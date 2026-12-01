import * as http from 'node:http';
import { networkInterfaces } from 'node:os';

import { getMachineId, resetRuntimeContext } from '@frontmcp/utils';

import { ExpressHostAdapter } from '../express.host.adapter';

// server/adapters/__tests__/express.host.adapter.spec.ts

// A worker's specs share http.globalAgent; its socket to a closed server whose port is reused fails with "socket hang up".
const noKeepAlive = { agent: false } as const;

// Mock base.host.adapter to break the import chain into ../../common (which pulls @frontmcp/auth)
jest.mock('../base.host.adapter', () => {
  class HostServerAdapter {
    registerRoute(..._args: unknown[]) {}
    registerMiddleware(..._args: unknown[]) {}
    prepare() {}
    getHandler() {
      return {};
    }
    async start() {}
  }
  return { HostServerAdapter };
});

// Track calls to the cors middleware factory
let corsCalls: unknown[] = [];
const mockCorsMiddleware = jest.fn((_req: unknown, _res: unknown, next: () => void) => next());

jest.mock('cors', () => {
  return jest.fn((options: unknown) => {
    corsCalls.push(options);
    return mockCorsMiddleware;
  });
});

describe('ExpressHostAdapter', () => {
  beforeEach(() => {
    corsCalls = [];
    mockCorsMiddleware.mockClear();
    (require('cors') as jest.Mock).mockClear();
  });

  describe('CORS configuration', () => {
    it('should not enable cors middleware when no options are provided', () => {
      new ExpressHostAdapter();

      expect(corsCalls).toHaveLength(0);
    });

    it('should not enable cors middleware when cors option is omitted', () => {
      new ExpressHostAdapter({});

      expect(corsCalls).toHaveLength(0);
    });

    it('should enable cors middleware with origin: true', () => {
      new ExpressHostAdapter({ cors: { origin: true, credentials: true } });

      expect(corsCalls).toHaveLength(1);
      expect(corsCalls[0]).toEqual({
        origin: true,
        credentials: true,
        maxAge: 300,
      });
    });

    it('should enable cors middleware with specific origin string', () => {
      new ExpressHostAdapter({
        cors: { origin: 'https://example.com', credentials: true, maxAge: 600 },
      });

      expect(corsCalls).toHaveLength(1);
      expect(corsCalls[0]).toEqual({
        origin: 'https://example.com',
        credentials: true,
        maxAge: 600,
      });
    });

    it('should enable cors middleware with array of origins', () => {
      new ExpressHostAdapter({
        cors: { origin: ['https://a.com', 'https://b.com'] },
      });

      expect(corsCalls).toHaveLength(1);
      expect(corsCalls[0]).toEqual({
        origin: ['https://a.com', 'https://b.com'],
        credentials: false,
        maxAge: 300,
      });
    });

    it('should enable cors middleware with origin function', () => {
      const originFn = (origin: string | undefined, cb: (err: Error | null, allow?: boolean) => void) => {
        cb(null, true);
      };
      new ExpressHostAdapter({ cors: { origin: originFn } });

      expect(corsCalls).toHaveLength(1);
      expect((corsCalls[0] as Record<string, unknown>).origin).toBe(originFn);
    });

    it('should not enable cors middleware when origin is false', () => {
      new ExpressHostAdapter({ cors: { origin: false } });

      expect(corsCalls).toHaveLength(0);
    });

    it('should not enable cors middleware when origin is undefined', () => {
      new ExpressHostAdapter({ cors: { credentials: true } });

      expect(corsCalls).toHaveLength(0);
    });

    it('should default credentials to false when not specified', () => {
      new ExpressHostAdapter({ cors: { origin: true } });

      expect(corsCalls).toHaveLength(1);
      expect((corsCalls[0] as Record<string, unknown>).credentials).toBe(false);
    });

    it('should default maxAge to 300 when not specified', () => {
      new ExpressHostAdapter({ cors: { origin: true } });

      expect(corsCalls).toHaveLength(1);
      expect((corsCalls[0] as Record<string, unknown>).maxAge).toBe(300);
    });
  });

  describe('response headers', () => {
    it('should expose Mcp-Session-Id in Access-Control-Expose-Headers when CORS is enabled', async () => {
      const adapter = new ExpressHostAdapter({ cors: { origin: true } });
      adapter.registerRoute('GET', '/test', (_req: unknown, res: any) => {
        res.status(200).json({ ok: true });
      });
      const app = adapter.getHandler();
      const server = http.createServer(app);

      await new Promise<void>((resolve) => server.listen(0, resolve));
      const port = (server.address() as any).port;

      try {
        const response = await new Promise<any>((resolve, reject) => {
          http.get(`http://127.0.0.1:${port}/test`, noKeepAlive, (res: any) => resolve(res)).on('error', reject);
        });

        const exposeHeaders = response.headers['access-control-expose-headers'];
        expect(exposeHeaders).toContain('Mcp-Session-Id');
        expect(exposeHeaders).toContain('WWW-Authenticate');
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('answers a request on a port that a closed server in this worker used', async () => {
      const listen = async (port: number) => {
        const adapter = new ExpressHostAdapter();
        adapter.registerRoute('GET', '/test', (_req: unknown, res: any) => {
          res.status(200).json({ ok: true });
        });
        const server = http.createServer(adapter.getHandler() as http.RequestListener);
        await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
        return server;
      };
      const statusOf = (port: number) =>
        new Promise<number>((resolve, reject) => {
          http
            .get(`http://127.0.0.1:${port}/test`, noKeepAlive, (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            })
            .on('error', reject);
        });

      const first = await listen(0);
      const port = (first.address() as { port: number }).port;
      expect(await statusOf(port)).toBe(200);
      await new Promise<void>((resolve) => first.close(() => resolve()));

      const second = await listen(port);
      try {
        expect(await statusOf(port)).toBe(200);
      } finally {
        second.closeAllConnections();
        await new Promise<void>((resolve) => second.close(() => resolve()));
      }
    });

    it('should not set Access-Control-Expose-Headers when CORS is disabled', async () => {
      const adapter = new ExpressHostAdapter();
      adapter.registerRoute('GET', '/test', (_req: unknown, res: any) => {
        res.status(200).json({ ok: true });
      });
      const app = adapter.getHandler();
      const server = http.createServer(app);

      await new Promise<void>((resolve) => server.listen(0, resolve));
      const port = (server.address() as any).port;

      try {
        const response = await new Promise<any>((resolve, reject) => {
          http.get(`http://127.0.0.1:${port}/test`, noKeepAlive, (res: any) => resolve(res)).on('error', reject);
        });

        const exposeHeaders = response.headers['access-control-expose-headers'];
        expect(exposeHeaders).toBeUndefined();
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  describe('security headers (#646)', () => {
    const fetchHeaders = async (adapter: ExpressHostAdapter, path = '/test'): Promise<http.IncomingHttpHeaders> => {
      adapter.registerRoute('GET', '/test', (_req: unknown, res: any) => {
        res.status(200).json({ ok: true });
      });
      const server = http.createServer(adapter.getHandler() as http.RequestListener);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      try {
        const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
          http.get(`http://127.0.0.1:${port}${path}`, noKeepAlive, resolve).on('error', reject);
        });
        res.resume();
        return res.headers;
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    };

    it('sends nosniff and X-Frame-Options DENY by default and never X-Powered-By', async () => {
      const headers = await fetchHeaders(new ExpressHostAdapter());
      expect(headers['x-content-type-options']).toBe('nosniff');
      expect(headers['x-frame-options']).toBe('DENY');
      expect(headers['x-powered-by']).toBeUndefined();
    });

    it('sends security headers on 404s too', async () => {
      const headers = await fetchHeaders(new ExpressHostAdapter(), '/nope');
      expect(headers['x-content-type-options']).toBe('nosniff');
      expect(headers['x-powered-by']).toBeUndefined();
    });

    it('applies configured headers and CSP', async () => {
      const headers = await fetchHeaders(
        new ExpressHostAdapter({
          securityHeaders: {
            hsts: 'max-age=31536000',
            frameOptions: 'SAMEORIGIN',
            custom: { 'Referrer-Policy': 'no-referrer' },
            csp: { enabled: true, directives: { 'default-src': "'self'" } },
          },
        }),
      );
      expect(headers['strict-transport-security']).toBe('max-age=31536000');
      expect(headers['x-frame-options']).toBe('SAMEORIGIN');
      expect(headers['referrer-policy']).toBe('no-referrer');
      expect(headers['content-security-policy']).toBe("default-src 'self'");
    });

    it('honours FRONTMCP_* env vars', async () => {
      process.env['FRONTMCP_HSTS'] = 'max-age=10';
      try {
        const headers = await fetchHeaders(new ExpressHostAdapter());
        expect(headers['strict-transport-security']).toBe('max-age=10');
      } finally {
        delete process.env['FRONTMCP_HSTS'];
      }
    });

    it('omits a header configured as false', async () => {
      const headers = await fetchHeaders(new ExpressHostAdapter({ securityHeaders: { frameOptions: false } }));
      expect(headers['x-frame-options']).toBeUndefined();
      expect(headers['x-content-type-options']).toBe('nosniff');
    });

    describe('X-FrontMCP-Machine-Id (#680)', () => {
      const originalMode = process.env['FRONTMCP_DEPLOYMENT_MODE'];
      afterEach(() => {
        if (originalMode === undefined) delete process.env['FRONTMCP_DEPLOYMENT_MODE'];
        else process.env['FRONTMCP_DEPLOYMENT_MODE'] = originalMode;
        resetRuntimeContext();
      });

      it.each([
        ['a route', '/test'],
        ['a 404', '/nope'],
      ])('is sent on %s in distributed mode', async (_label, path) => {
        process.env['FRONTMCP_DEPLOYMENT_MODE'] = 'distributed';
        resetRuntimeContext();
        const headers = await fetchHeaders(new ExpressHostAdapter(), path);
        expect(headers['x-frontmcp-machine-id']).toBe(getMachineId());
      });

      it('is not sent outside distributed mode', async () => {
        delete process.env['FRONTMCP_DEPLOYMENT_MODE'];
        resetRuntimeContext();
        const headers = await fetchHeaders(new ExpressHostAdapter(), '/nope');
        expect(headers['x-frontmcp-machine-id']).toBeUndefined();
      });
    });
  });

  describe('route registration', () => {
    it('should register routes with the correct method and path', () => {
      const adapter = new ExpressHostAdapter();
      const handler = jest.fn();

      // Should not throw
      adapter.registerRoute('GET', '/test', handler);
      adapter.registerRoute('POST', '/submit', handler);
    });

    it('should register middleware', () => {
      const adapter = new ExpressHostAdapter();
      const handler = jest.fn();

      adapter.registerMiddleware('/api', handler);
    });
  });

  describe('getHandler()', () => {
    it('should return the Express application', () => {
      const adapter = new ExpressHostAdapter();
      const handler = adapter.getHandler();

      expect(handler).toBeDefined();
      expect(typeof handler).toBe('function');
    });

    it('should call prepare() automatically', () => {
      const adapter = new ExpressHostAdapter();
      const prepareSpy = jest.spyOn(adapter, 'prepare');

      adapter.getHandler();

      expect(prepareSpy).toHaveBeenCalled();
    });
  });

  describe('prepare()', () => {
    it('should be idempotent', () => {
      const adapter = new ExpressHostAdapter();

      // Should not throw when called multiple times
      adapter.prepare();
      adapter.prepare();
    });
  });

  describe('body-parser limit (issue #410)', () => {
    type AddrInfo = { port: number; address: string; family: string };

    type TestResponse = { json: (payload: { size: number }) => void };
    const startServer = async (adapter: ExpressHostAdapter): Promise<{ url: string; close: () => Promise<void> }> => {
      adapter.registerRoute('POST', '/echo', (req: unknown, res: unknown) => {
        const body = (req as { body: unknown }).body;
        (res as TestResponse).json({ size: JSON.stringify(body).length });
      });
      const server = http.createServer(adapter.getHandler() as http.RequestListener);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address() as AddrInfo;
      return {
        url: `http://127.0.0.1:${addr.port}/echo`,
        close: () => new Promise((resolve) => server.close(() => resolve())),
      };
    };

    const post = async (
      url: string,
      payload: string,
      contentType: string,
    ): Promise<{ status: number; body: unknown }> => {
      const { hostname, port, pathname } = new URL(url);
      return new Promise((resolve, reject) => {
        const req = http.request(
          {
            ...noKeepAlive,
            method: 'POST',
            hostname,
            port,
            path: pathname,
            headers: { 'content-type': contentType, 'content-length': Buffer.byteLength(payload) },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(c as Buffer));
            res.on('end', () => {
              const raw = Buffer.concat(chunks).toString('utf-8');
              let body: unknown = raw;
              try {
                body = JSON.parse(raw);
              } catch {
                /* leave raw */
              }
              resolve({ status: res.statusCode ?? 0, body });
            });
          },
        );
        req.on('error', reject);
        req.write(payload);
        req.end();
      });
    };

    const postJson = (url: string, payload: string) => post(url, payload, 'application/json');
    const postForm = (url: string, payload: string) => post(url, payload, 'application/x-www-form-urlencoded');

    it('accepts a small body under the default limit', async () => {
      const adapter = new ExpressHostAdapter();
      const { url, close } = await startServer(adapter);
      try {
        const payload = JSON.stringify({ msg: 'x'.repeat(1024) });
        const { status, body } = await postJson(url, payload);
        expect(status).toBe(200);
        expect(body).toMatchObject({ size: expect.any(Number) });
      } finally {
        await close();
      }
    });

    it('accepts a 1MB body under the default 4mb limit (locks in the new default — regression for issue #410)', async () => {
      const adapter = new ExpressHostAdapter();
      const { url, close } = await startServer(adapter);
      try {
        // 1MB of JSON payload — well above the old 100KB body-parser default,
        // comfortably under the new 4MB default.
        const payload = JSON.stringify({ blob: 'A'.repeat(1024 * 1024) });
        const { status } = await postJson(url, payload);
        expect(status).toBe(200);
      } finally {
        await close();
      }
    });

    it('rejects a body over the configured limit with a structured JSON-RPC 413 envelope', async () => {
      const adapter = new ExpressHostAdapter({ bodyLimit: '10kb' });
      const { url, close } = await startServer(adapter);
      try {
        const payload = JSON.stringify({ blob: 'A'.repeat(50 * 1024) });
        const { status, body } = await postJson(url, payload);
        expect(status).toBe(413);
        expect(body).toMatchObject({
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32600,
            message: 'Payload Too Large',
            data: { limit: expect.any(Number), length: expect.any(Number) },
          },
        });
      } finally {
        await close();
      }
    });

    it('honors a custom raised bodyLimit', async () => {
      // 200KB request body; default would have rejected anything past 100KB,
      // and our new 4mb default accepts it — but here we explicitly set a
      // tighter limit of 500kb to prove the option is honored.
      const adapter = new ExpressHostAdapter({ bodyLimit: '500kb' });
      const { url, close } = await startServer(adapter);
      try {
        const payload = JSON.stringify({ blob: 'A'.repeat(200 * 1024) });
        const { status } = await postJson(url, payload);
        expect(status).toBe(200);
      } finally {
        await close();
      }
    });

    it('uses urlencodedLimit independently from bodyLimit when both are set', async () => {
      // Confirm urlencodedLimit is actually consumed by exercising the
      // urlencoded parser (Content-Type: application/x-www-form-urlencoded).
      // The form payload sits between urlencodedLimit (1kb) and bodyLimit
      // (500kb) — the urlencoded parser must 413 it. If urlencodedLimit
      // wiring regresses (falls back to bodyLimit's 500kb), this test fails.
      const adapter = new ExpressHostAdapter({ bodyLimit: '500kb', urlencodedLimit: '1kb' });
      const { url, close } = await startServer(adapter);
      try {
        // ~5kb form payload — well over urlencodedLimit, well under bodyLimit.
        const payload = `blob=${'A'.repeat(5 * 1024)}`;
        const { status, body } = await postForm(url, payload);
        expect(status).toBe(413);
        expect(body).toMatchObject({
          jsonrpc: '2.0',
          error: { code: -32600, message: 'Payload Too Large' },
        });
      } finally {
        await close();
      }
    });

    it('runs CORS middleware before body parsers for oversized payloads (CodeRabbit PR #422)', async () => {
      // Regression: CORS middleware previously ran AFTER body parsers, so a
      // body-too-large 413 short-circuited to our error handler without ever
      // hitting CORS — and browsers refused to surface the structured
      // JSON-RPC error body to client JS.
      //
      // The `cors` module is mocked above so `mockCorsMiddleware` is the
      // actual middleware installed in the Express stack. If CORS is ordered
      // BEFORE the body parsers, an oversized request still hits the cors
      // middleware (which calls next()) before the parser throws
      // entity.too.large. If CORS regresses back to after the parsers, the
      // parser rejects first and the cors middleware is NEVER invoked.
      const adapter = new ExpressHostAdapter({
        bodyLimit: '10kb',
        cors: { origin: 'https://example.com', credentials: false },
      });
      const { url, close } = await startServer(adapter);
      try {
        const payload = JSON.stringify({ blob: 'A'.repeat(50 * 1024) });
        const { status } = await postJson(url, payload);
        // Parser still rejects oversized body with 413.
        expect(status).toBe(413);
        // CORS factory was wired exactly once with our explicit origin…
        expect(corsCalls).toHaveLength(1);
        expect(corsCalls[0]).toMatchObject({ origin: 'https://example.com', credentials: false });
        // …and crucially, the CORS middleware actually ran on the oversized
        // request before the body parser rejected it. If the order regresses,
        // this expectation fails because the parser short-circuits to the
        // 413 error handler without invoking subsequent middleware.
        expect(mockCorsMiddleware).toHaveBeenCalled();
      } finally {
        await close();
      }
    });
  });
});

/**
 * DNS-rebinding protection and deployment shape (GHSA-mc9g-v2cp-vfff).
 *
 * A DERIVED allow-list is only sound when this process owns the listener and so
 * knows the address and port clients reach it on. A serverless handler
 * (`getHandler()`) never calls `start()` and its public hostname is unknowable
 * here, so deriving one there would 403 every real request.
 */
describe('ExpressHostAdapter — derived host allow-list scope', () => {
  async function get(app: unknown, host: string): Promise<number> {
    const http = await import('node:http');
    const server = http.createServer(app as never);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      return await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { ...noKeepAlive, hostname: '127.0.0.1', port, path: '/', headers: { Host: host } },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end();
      });
    } finally {
      server.close();
    }
  }

  it('does NOT derive an allow-list for a serverless handler', async () => {
    // getHandler() without start() — the Vercel/Lambda shape.
    const adapter = new ExpressHostAdapter();
    adapter.registerRoute('GET', '/', (_req, res) => res.status(200).json({ ok: true }));

    expect(await get(adapter.getHandler(), 'myapp.vercel.app')).toBe(200);
  });

  it('still honours an EXPLICIT allow-list for a serverless handler', async () => {
    const adapter = new ExpressHostAdapter({
      security: { dnsRebindingProtection: { allowedHosts: ['myapp.vercel.app'] } },
    });
    adapter.registerRoute('GET', '/', (_req, res) => res.status(200).json({ ok: true }));
    const app = adapter.getHandler();

    expect(await get(app, 'myapp.vercel.app')).toBe(200);
    expect(await get(app, 'evil.example')).toBe(403);
  });

  /**
   * Drive whatever host validation the adapter has installed.
   *
   * `start()` opens a listener the adapter does not expose, so asserting over
   * real HTTP here would leak one. The full HTTP path is covered by
   * `apps/e2e/demo-e2e-standalone/e2e/dns-rebinding-default.e2e.spec.ts`; what
   * matters at this level is WHICH allow-list the adapter derived.
   */
  function checkHost(adapter: ExpressHostAdapter, host: string): number | 'allowed' {
    const validate = (adapter as unknown as { hostValidation?: (req: never, res: never, next: () => void) => void })
      .hostValidation;
    if (!validate) return 'allowed';

    let status: number | 'allowed' = 'allowed';
    const res = { status: (code: number) => ({ json: () => (status = code) }) };
    validate({ headers: { host } } as never, res as never, () => undefined);
    return status;
  }

  it('derives from the arguments start() is called with, not from options', async () => {
    // A direct caller passes the listener to `start()` and nothing to the
    // constructor. Predicting the address from options instead left this
    // loopback listener — exactly the DNS-rebinding target — unprotected.
    const adapter = new ExpressHostAdapter();
    (adapter as unknown as { enableDerivedHostValidation(p: number, b?: string): void }).enableDerivedHostValidation(
      3000,
      '127.0.0.1',
    );

    expect(checkHost(adapter, '127.0.0.1:3000')).toBe('allowed');
    expect(checkHost(adapter, 'localhost:3000')).toBe('allowed');
    expect(checkHost(adapter, 'evil.attacker.example')).toBe(403);
  });

  it('does not derive an allow-list for a unix-socket listener', () => {
    // The socket's filesystem permissions are the boundary; clients send an
    // arbitrary placeholder Host.
    const adapter = new ExpressHostAdapter();
    (adapter as unknown as { enableDerivedHostValidation(p: string): void }).enableDerivedHostValidation(
      '/tmp/frontmcp.sock',
    );

    expect(checkHost(adapter, 'anything.example')).toBe('allowed');
  });

  it('stays silent for a unix-socket listener instead of calling it routable', () => {
    // A socket binds no address, so the routable-bind warning is both wrong and
    // bad advice: acting on it (setting allowedHosts) would enforce a TCP host
    // list against the placeholder Host a socket client sends.
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const adapter = new ExpressHostAdapter();
      (adapter as unknown as { enableDerivedHostValidation(p: string): void }).enableDerivedHostValidation(
        '/tmp/frontmcp.sock',
      );

      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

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

  it('warns and does not enforce when start() binds a routable address', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const adapter = new ExpressHostAdapter();
      (adapter as unknown as { enableDerivedHostValidation(p: number, b?: string): void }).enableDerivedHostValidation(
        3000,
        '0.0.0.0',
      );

      expect(checkHost(adapter, 'anything.example')).toBe('allowed');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('routable'));
    } finally {
      warn.mockRestore();
    }
  });
});

/**
 * Proposal 1.7: a loopback server checks `Origin` too. A page on another site can POST to
 * 127.0.0.1 without any rebinding (the Host is a loopback name), and only its `Origin` tells it apart.
 */
describe('ExpressHostAdapter — derived Origin check on a loopback bind', () => {
  type HostValidation = (req: never, res: never, next: () => void) => void;

  function check(
    adapter: ExpressHostAdapter,
    headers: Record<string, string>,
  ): 'allowed' | { status: number; body: unknown } {
    const validate = (adapter as unknown as { hostValidation?: HostValidation }).hostValidation;
    if (!validate) return 'allowed';
    let outcome: 'allowed' | { status: number; body: unknown } = 'allowed';
    const res = { status: (status: number) => ({ json: (body: unknown) => (outcome = { status, body }) }) };
    validate({ headers } as never, res as never, () => undefined);
    return outcome;
  }

  function listening(adapter: ExpressHostAdapter, port: number, bindAddress: string): ExpressHostAdapter {
    (adapter as unknown as { enableDerivedHostValidation(p: number, b?: string): void }).enableDerivedHostValidation(
      port,
      bindAddress,
    );
    return adapter;
  }

  const host = 'localhost:3000';

  it('refuses a request from another origin with the response an explicit allowedOrigins gives', () => {
    const derived = listening(new ExpressHostAdapter(), 3000, '127.0.0.1');
    const explicit = new ExpressHostAdapter({
      security: { dnsRebindingProtection: { allowedOrigins: ['https://app.example.com'] } },
    });

    const refused = check(derived, { host, origin: 'https://evil.example' });

    expect(refused).toEqual({ status: 403, body: { error: 'Forbidden', message: 'Invalid Origin header' } });
    expect(check(explicit, { host, origin: 'https://evil.example' })).toEqual(refused);
  });

  it('refuses every Origin under an explicitly empty allowedOrigins, and allows a request with none', () => {
    const adapter = new ExpressHostAdapter({ security: { dnsRebindingProtection: { allowedOrigins: [] } } });

    expect(check(adapter, { host, origin: 'https://evil.example' })).toMatchObject({ status: 403 });
    expect(check(adapter, { host })).toBe('allowed');
  });

  it('allows a request with no Origin, and one from the server itself', () => {
    const adapter = listening(new ExpressHostAdapter(), 3000, '127.0.0.1');

    expect(check(adapter, { host })).toBe('allowed');
    expect(check(adapter, { host, origin: 'http://localhost:3000' })).toBe('allowed');
    expect(check(adapter, { host, origin: 'http://127.0.0.1:3000' })).toBe('allowed');
    expect(check(adapter, { host, origin: 'http://[::1]:3000' })).toBe('allowed');
  });

  it('refuses Origin null and matches the spellings of its own origin', () => {
    const adapter = listening(new ExpressHostAdapter(), 3000, '127.0.0.1');

    expect(check(adapter, { host, origin: 'null' })).toMatchObject({ status: 403 });
    expect(check(adapter, { host, origin: 'HTTP://LOCALHOST:3000' })).toBe('allowed');
    expect(check(adapter, { host, origin: 'http://[0:0:0:0:0:0:0:1]:3000' })).toBe('allowed');
    expect(check(adapter, { host, origin: 'https://127.0.0.1:3000' })).toBe('allowed');
    expect(check(adapter, { host, origin: 'http://127.0.0.2:3000' })).toMatchObject({ status: 403 });
  });

  it('matches a default port only for its own scheme', () => {
    const adapter = listening(new ExpressHostAdapter(), 80, '127.0.0.1');

    expect(check(adapter, { host: 'localhost', origin: 'http://localhost' })).toBe('allowed');
    expect(check(adapter, { host: 'localhost', origin: 'https://localhost' })).toMatchObject({ status: 403 });
  });

  it('refuses a loopback page served on another port', () => {
    const adapter = listening(new ExpressHostAdapter(), 3000, '127.0.0.1');

    expect(check(adapter, { host, origin: 'http://localhost:8080' })).toMatchObject({ status: 403 });
  });

  it('allows the origins an explicit CORS list names', () => {
    const adapter = listening(new ExpressHostAdapter({ cors: { origin: ['https://app.example.com'] } }), 3000, '::1');

    expect(check(adapter, { host, origin: 'https://app.example.com' })).toBe('allowed');
    expect(check(adapter, { host, origin: 'https://evil.example' })).toMatchObject({ status: 403 });
  });

  it.each([true, '*', () => undefined])('checks no Origin when CORS admits any origin (%p)', (origin) => {
    const adapter = listening(new ExpressHostAdapter({ cors: { origin: origin as never } }), 3000, '127.0.0.1');

    expect(check(adapter, { host, origin: 'https://evil.example' })).toBe('allowed');
  });

  it('lets an explicit allowedOrigins win over the derived list', () => {
    const adapter = listening(
      new ExpressHostAdapter({ security: { dnsRebindingProtection: { allowedOrigins: ['https://app.example.com'] } } }),
      3000,
      '127.0.0.1',
    );

    expect(check(adapter, { host, origin: 'https://app.example.com' })).toBe('allowed');
    expect(check(adapter, { host, origin: 'http://localhost:3000' })).toMatchObject({ status: 403 });
  });

  it('keeps the derived Host check when only allowedOrigins is configured (#1344)', () => {
    const adapter = listening(
      new ExpressHostAdapter({ security: { dnsRebindingProtection: { allowedOrigins: ['https://app.example.com'] } } }),
      3000,
      '127.0.0.1',
    );

    expect(check(adapter, { host: 'evil.example' })).toMatchObject({ status: 403 });
    expect(check(adapter, { host: 'evil.example', origin: 'https://app.example.com' })).toMatchObject({ status: 403 });
    expect(check(adapter, { host, origin: 'https://app.example.com' })).toBe('allowed');
  });

  it('checks a configured allowedOrigins before start(), which a serverless handler never calls', () => {
    const adapter = new ExpressHostAdapter({
      security: { dnsRebindingProtection: { allowedOrigins: ['https://app.example.com'] } },
    });

    expect(check(adapter, { host: 'mcp.example.com', origin: 'https://evil.example' })).toMatchObject({ status: 403 });
    expect(check(adapter, { host: 'mcp.example.com', origin: 'https://app.example.com' })).toBe('allowed');
  });

  it('keeps checking a configured allowedOrigins on a routable bind, which derives no Host list', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const adapter = listening(
        new ExpressHostAdapter({
          security: { dnsRebindingProtection: { allowedOrigins: ['https://app.example.com'] } },
        }),
        3000,
        '0.0.0.0',
      );

      expect(check(adapter, { host: 'mcp.example.com', origin: 'https://evil.example' })).toMatchObject({
        status: 403,
      });
      expect(check(adapter, { host: 'mcp.example.com' })).toBe('allowed');
    } finally {
      warn.mockRestore();
    }
  });

  it('leaves Origin to the operator when the Host list is explicit', () => {
    const adapter = listening(
      new ExpressHostAdapter({ security: { dnsRebindingProtection: { allowedHosts: [host] } } }),
      3000,
      '127.0.0.1',
    );

    expect(check(adapter, { host, origin: 'https://evil.example' })).toBe('allowed');
  });

  it('checks no Origin on a routable bind', () => {
    const adapter = listening(
      new ExpressHostAdapter({ listen: { issuer: 'https://mcp.example.com' } }),
      3000,
      '0.0.0.0',
    );

    expect(check(adapter, { host: 'mcp.example.com', origin: 'https://evil.example' })).toBe('allowed');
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

  it('does nothing when the server never started', async () => {
    await expect(new ExpressHostAdapter().stop()).resolves.toBeUndefined();
  });
});

describe('ExpressHostAdapter request errors', () => {
  type Answer = { status: number; contentType?: string; body: string } | 'closed';

  let server: http.Server;
  let errorLog: jest.SpyInstance;

  const get = (path: string): Promise<Answer> => {
    const { port } = server.address() as import('node:net').AddressInfo;
    return new Promise((resolve) => {
      const request = http.get({ ...noKeepAlive, host: '127.0.0.1', port, path }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, contentType: res.headers['content-type'], body }));
        res.on('error', () => resolve('closed'));
      });
      request.on('error', () => resolve('closed'));
    });
  };

  beforeAll(async () => {
    errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { InvalidInputError } = await import('../../../errors/mcp.error');
    const adapter = new ExpressHostAdapter();
    adapter.registerRoute('GET', '/ok', (_req, res) => {
      res.status(200).json({ ok: true });
    });
    adapter.registerRoute('GET', '/fails', async () => {
      throw new TypeError('the handler failed');
    });
    adapter.registerRoute('GET', '/refuses', async () => {
      throw new InvalidInputError('the input was refused');
    });
    adapter.registerRoute('GET', '/fails-mid-response', async (_req, res) => {
      res.status(200).write('partial');
      throw new TypeError('the handler failed');
    });
    adapter.registerMiddleware('/middleware-fails', async () => {
      throw new TypeError('the middleware failed');
    });
    server = http.createServer(adapter.getHandler() as http.RequestListener);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    errorLog.mockRestore();
  });

  it('answers 500 to a route whose handler rejects, and keeps serving', async () => {
    expect(await get('/fails')).toEqual({
      status: 500,
      contentType: 'text/plain; charset=utf-8',
      body: 'Internal Server Error',
    });
    expect(errorLog).toHaveBeenCalledWith('[frontmcp] HTTP request failed:', expect.any(TypeError));
    expect(await get('/ok')).toEqual(expect.objectContaining({ status: 200, body: '{"ok":true}' }));
  });

  it('answers a public error a handler rejects with by its status and message', async () => {
    expect(await get('/refuses')).toEqual({
      status: 400,
      contentType: 'application/json; charset=utf-8',
      body: '{"error":"the input was refused"}',
    });
  });

  it('answers 500 to a middleware that rejects', async () => {
    expect(await get('/middleware-fails')).toEqual(expect.objectContaining({ status: 500 }));
  });

  it('closes the connection of a response that had started when its handler rejects', async () => {
    expect(await get('/fails-mid-response')).toBe('closed');
    expect(await get('/ok')).toEqual(expect.objectContaining({ status: 200 }));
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
