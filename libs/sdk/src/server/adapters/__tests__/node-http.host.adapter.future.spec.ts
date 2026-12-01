// The 1.x notices of the node:http host and its native mode (`future.builtInHost`, or no Express installed) (#1539).
import { gzipSync } from 'node:zlib';

import type { ServerRequest, ServerResponse } from '../../../common';
import { HttpHostFeatureError } from '../../../errors/transport.errors';
import { sdkHttpHandler } from '../../sdk-http-handler';
import { createBuiltInHost } from '../host-kit';
import { HostNotices } from '../host-notices';
import { NodeHttpHostAdapter } from '../node-http.host.adapter';
import { send, type Exchange } from './node-http.host.parity';

const portOf = (host: NodeHttpHostAdapter): number =>
  (
    (host as unknown as { listener: { server: import('node:http').Server } }).listener.server.address() as {
      port: number;
    }
  ).port;
const expressBuilt = (host: NodeHttpHostAdapter): boolean =>
  (host as unknown as { express?: unknown }).express !== undefined;

const echo = (req: ServerRequest, res: ServerResponse) =>
  res.json({ body: req.body ?? null, bytes: req.bodyBytes?.length ?? null, query: req.query ?? null });

describe('the node:http host', () => {
  const hosts: NodeHttpHostAdapter[] = [];
  let log: { warn: jest.Mock; info: jest.Mock };
  let notices: HostNotices;

  beforeAll(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  beforeEach(() => {
    log = { warn: jest.fn(), info: jest.fn() };
    notices = new HostNotices(true);
    notices.attach(log);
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

  const warnings = () => log.warn.mock.calls.map(([message]) => String(message));

  describe('in 1.x, on the installed Express 4', () => {
    const host = () => new NodeHttpHostAdapter(undefined, { major: 4 }, { notices });

    it('says once that a route of its own makes Express serve every request', async () => {
      await started(host(), (h) => {
        h.registerRoute('GET', '/a', echo as never);
        h.registerRoute('GET', '/b', echo as never);
      });

      expect(warnings()).toEqual([
        expect.stringMatching(
          /^GET \/a is the server's own, so Express serves every request\. .*future: \{ builtInHost: true \}/,
        ),
      ]);
    });

    it.each<[string, Exchange, RegExp]>([
      ['a query string', { method: 'GET', path: '/mcp?a[b]=1' }, /^A query string is parsed by Express 4/],
      [
        'a form body',
        { method: 'POST', path: '/mcp', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'a=1' },
        /^A form body .* flat fields/,
      ],
      [
        'JSON in another charset',
        {
          method: 'POST',
          path: '/mcp',
          headers: { 'content-type': 'application/json; charset=utf-16le' },
          body: Buffer.from('{}', 'utf16le'),
        },
        /^A JSON body in a charset other than UTF-8 .* 415 .*builtInHost/,
      ],
    ])('says once that Express parses %s', async (_name, exchange, notice) => {
      const served = await started(host(), (h) => h.registerRoute('GET', '/mcp', sdkHttpHandler(echo) as never));
      served.registerRoute('POST', '/mcp', sdkHttpHandler(echo) as never);

      await send(portOf(served), exchange);
      await send(portOf(served), exchange);

      expect(warnings()).toEqual([expect.stringMatching(notice)]);
    });

    it('says nothing about a compressed body, which 2.0 serves too', async () => {
      const served = await started(host(), (h) => h.registerRoute('POST', '/mcp', sdkHttpHandler(echo) as never));

      await send(portOf(served), {
        method: 'POST',
        path: '/mcp',
        headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
        body: gzipSync('{}'),
      });

      expect(warnings()).toEqual([]);
    });
  });

  describe('native: the built-in host as 2.0 runs it', () => {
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
      expect(expressBuilt(host)).toBe(false);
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

    it.each<[string, Record<string, string>, Buffer | string]>([
      [
        'JSON in another charset',
        { 'content-type': 'application/json; charset=utf-16le' },
        Buffer.from('{}', 'utf16le'),
      ],
      ['a compressed body', { 'content-type': 'application/json', 'content-encoding': 'gzip' }, gzipSync('{}')],
    ])('answers 415 to %s', async (_name, headers, body) => {
      const host = await started(native(), (h) => h.registerRoute('POST', '/mcp', sdkHttpHandler(echo) as never));

      const answer = await send(portOf(host), { method: 'POST', path: '/mcp', headers, body });

      expect(answer.status).toBe(415);
      expect(JSON.parse(answer.body)).toMatchObject({ error: { code: -32600 } });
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
      expect(expressBuilt(host)).toBe(false);
    });
  });
});
