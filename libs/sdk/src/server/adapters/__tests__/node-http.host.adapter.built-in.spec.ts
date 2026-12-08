// The built-in node:http host, which serves every Node server without Express (#1582).
import * as http from 'node:http';

import type { ServerRequest, ServerResponse } from '../../../common';
import { HttpHostFeatureError } from '../../../errors/transport.errors';
import { sdkHttpHandler } from '../../sdk-http-handler';
import { createBuiltInHost } from '../host-kit';
import { NodeHttpHostAdapter } from '../node-http.host.adapter';
import { send } from './http-exchange';

const portOf = (host: NodeHttpHostAdapter): number =>
  (
    (host as unknown as { listener: { server: http.Server } }).listener.server.address() as {
      port: number;
    }
  ).port;

const echo = (req: ServerRequest, res: ServerResponse) =>
  res.json({ body: req.body ?? null, bytes: req.bodyBytes?.length ?? null, query: req.query ?? null });

describe('the node:http host', () => {
  const hosts: NodeHttpHostAdapter[] = [];

  beforeAll(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    await Promise.all(hosts.splice(0).map((host) => host.stop(0)));
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  async function started(host: NodeHttpHostAdapter, register: (host: NodeHttpHostAdapter) => void) {
    register(host);
    await host.start(0, '127.0.0.1');
    hosts.push(host);
    return host;
  }

  describe('serving without Express', () => {
    const native = () => createBuiltInHost() as NodeHttpHostAdapter;

    it("serves a route of the server's own itself, with flat form fields", async () => {
      const host = await started(native(), (h) => h.registerRoute('POST', '/form', echo as never));

      const answer = await send(portOf(host), {
        method: 'POST',
        path: '/form?a[b]=1',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'a[b]=1&x=1&x=2',
      });

      expect(JSON.parse(answer.body)).toEqual({
        body: { 'a[b]': '1', x: ['1', '2'] },
        bytes: 14,
        query: { 'a[b]': '1' },
      });
    });

    it('keeps form fields named like the members of an object', async () => {
      const fieldsOf = (req: ServerRequest, res: ServerResponse) => res.json(Object.entries(req.body as object));
      const host = await started(native(), (h) => h.registerRoute('POST', '/form', fieldsOf as never));

      const answer = await send(portOf(host), {
        method: 'POST',
        path: '/form',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'constructor=abc&__proto__=x&toString=1&toString=2',
      });

      expect(JSON.parse(answer.body)).toEqual([
        ['constructor', 'abc'],
        ['__proto__', 'x'],
        ['toString', ['1', '2']],
      ]);
    });

    it('answers 415 to JSON in another charset', async () => {
      const host = await started(native(), (h) => h.registerRoute('POST', '/mcp', sdkHttpHandler(echo) as never));

      const answer = await send(portOf(host), {
        method: 'POST',
        path: '/mcp',
        headers: { 'content-type': 'application/json; charset=utf-16le' },
        body: Buffer.from('{}', 'utf16le'),
      });

      expect(answer.status).toBe(415);
      expect(JSON.parse(answer.body)).toMatchObject({ error: { code: -32600 } });
    });

    it.each([
      ['application/json; profile="a; charset=iso-8859-1"; charset=utf-8', 200],
      ['application/json; profile="a; charset=iso-8859-1"', 200],
      ['application/json;charset="UTF-8"', 200],
      ['application/json; charset="iso-8859-1"', 415],
    ])('reads the charset of %s from its own parameter only', async (contentType, status) => {
      const host = await started(native(), (h) => h.registerRoute('POST', '/json', echo as never));

      const answer = await send(portOf(host), {
        method: 'POST',
        path: '/json',
        headers: { 'content-type': contentType },
        body: '{"a":1}',
      });

      expect(answer.status).toBe(status);
      if (status === 200) expect(JSON.parse(answer.body).body).toEqual({ a: 1 });
    });

    it('replaces only the top-level charset of a string answer, keeping quoted parameters whole', async () => {
      const host = await started(native(), (h) => {
        h.registerRoute('GET', '/quoted', ((_req: ServerRequest, res: ServerResponse) => {
          res.setHeader('Content-Type', 'text/plain; profile="a; charset=legacy"; charset=latin1');
          res.send('hi');
        }) as never);
        h.registerRoute('GET', '/plain', ((_req: ServerRequest, res: ServerResponse) => {
          res.setHeader('Content-Type', 'text/plain; charset=legacy');
          res.send('hi');
        }) as never);
      });

      const [quoted, plain] = await Promise.all([
        send(portOf(host), { method: 'GET', path: '/quoted' }),
        send(portOf(host), { method: 'GET', path: '/plain' }),
      ]);

      expect(quoted.headers['content-type']).toBe('text/plain; profile="a; charset=legacy"; charset=utf-8');
      expect(plain.headers['content-type']).toBe('text/plain; charset=utf-8');
    });

    it('gives req.protocol as https when TLS ends in the process that mounts its listener', async () => {
      const host = native();
      host.registerRoute('GET', '/protocol', ((req: ServerRequest & { protocol?: string }, res: ServerResponse) =>
        res.json({ protocol: req.protocol })) as never);
      const listener = host.getRequestListener();
      const tlsServer = http.createServer((req, res) => {
        (req.socket as unknown as { encrypted: boolean }).encrypted = true;
        listener(req, res);
      });
      const plainServer = http.createServer(listener);
      const listen = (server: http.Server) =>
        new Promise<number>((resolve) =>
          server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)),
        );
      try {
        const [tlsPort, plainPort] = await Promise.all([listen(tlsServer), listen(plainServer)]);

        const [overTls, plain] = await Promise.all([
          send(tlsPort, { method: 'GET', path: '/protocol' }),
          send(plainPort, { method: 'GET', path: '/protocol' }),
        ]);

        expect([JSON.parse(overTls.body), JSON.parse(plain.body)]).toEqual([
          { protocol: 'https' },
          { protocol: 'http' },
        ]);
      } finally {
        await Promise.all([tlsServer, plainServer].map((server) => new Promise((resolve) => server.close(resolve))));
      }
    });

    it('throws on an Express-only member, naming it and the package that brings Express', async () => {
      const host = await started(native(), (h) =>
        h.registerRoute('GET', '/file', ((_req: ServerRequest, res: ServerResponse & { sendFile?: unknown }) => {
          try {
            void res.sendFile;
          } catch (error) {
            res.status(200).json({ error: (error as Error).message, refused: error instanceof HttpHostFeatureError });
          }
        }) as never),
      );

      const answer = JSON.parse((await send(portOf(host), { method: 'GET', path: '/file' })).body);

      expect(answer.refused).toBe(true);
      expect(answer.error).toMatch(
        /^res\.sendFile is not available on the built-in HTTP host: .*npm i @frontmcp\/host-express/,
      );
    });

    it('redirects without Express', async () => {
      const host = await started(native(), (h) =>
        h.registerRoute('GET', '/old', ((_req: ServerRequest, res: ServerResponse) => res.redirect('/new')) as never),
      );

      const answer = await send(portOf(host), { method: 'GET', path: '/old' });

      expect(answer.status).toBe(302);
      expect(answer.headers['location']).toBe('/new');
    });

    it("refuses a path only Express's router matches", () => {
      expect(() => native().registerRoute('GET', '/files/*rest', echo as never)).toThrow(HttpHostFeatureError);
    });

    it('returns its request listener from getHandler()', () => {
      const host = native();

      expect(host.getHandler()).toBe(host.getRequestListener());
      expect(typeof host.getHandler()).toBe('function');
    });
  });

  it('answers a request and response a serverless adapter builds without a socket', async () => {
    const host = createBuiltInHost();
    host.registerRoute('POST', '/echo', echo as never);
    const body = Buffer.from('{"a":1}');
    const request = new http.IncomingMessage({ encrypted: true, readable: true, destroy() {} } as never);
    Object.assign(request, { method: 'POST', url: '/echo', complete: true, body });
    request.headers = { host: 'localhost', 'content-type': 'application/json', 'content-length': String(body.length) };
    request._read = () => {
      request.push(body);
      request.push(null);
    };
    const response = new http.ServerResponse(request);
    const written: Buffer[] = [];
    const finished = new Promise<void>((resolve) => response.on('finish', () => resolve()));
    response.assignSocket({
      _writableState: {},
      writable: true,
      on() {},
      removeListener() {},
      destroy() {},
      cork() {},
      uncork() {},
      write(chunk: Buffer | string, encoding?: unknown, done?: () => void) {
        written.push(Buffer.from(chunk));
        (typeof encoding === 'function' ? encoding : done)?.();
        return true;
      },
    } as never);

    host.getRequestListener()!(request, response);
    await finished;

    const raw = Buffer.concat(written).toString('utf8');
    expect(raw).toMatch(/^HTTP\/1\.1 200 /);
    expect(JSON.parse(raw.slice(raw.indexOf('\r\n\r\n') + 4))).toEqual({ body: { a: 1 }, bytes: 7, query: {} });
  });
});
