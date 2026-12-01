// The host check, the IP filter, auth and the router see one path on the node:http host, however it is written (#1584).
import type * as http from 'node:http';

import type { HttpOutput, ServerRequest } from '../../../../libs/sdk/src/common';
import { send, type Exchange } from '../../../../libs/sdk/src/server/adapters/__tests__/node-http.host.parity';
import type { HostServerAdapter } from '../../../../libs/sdk/src/server/adapters/base.host.adapter';
import { ExpressHostAdapter } from '../../../../libs/sdk/src/server/adapters/express.host.adapter';
import { NodeHttpHostAdapter } from '../../../../libs/sdk/src/server/adapters/node-http.host.adapter';
import { wrapWithIpFilter, type CheckClientIpFn } from '../../../../libs/sdk/src/server/custom-routes.helper';
import { sdkHttpHandler } from '../../../../libs/sdk/src/server/sdk-http-handler';

/** Where each guard and the route saw the request: the full path, with the mount path in front. */
interface Seen {
  root?: string;
  auth?: string;
  ipFilter?: string;
  route?: string;
}
type SeenRequest = ServerRequest & { seen?: Seen; baseUrl?: string };

const GUARDED_PATH = '/admin/report';
const ALLOWED_CLIENT = '10.0.0.1';
const ALLOWED = { authorization: 'Bearer ok', 'x-client-ip': ALLOWED_CLIENT };

const PATH_VARIANTS = [
  ...[GUARDED_PATH, '/ADMIN/Report', '/admin/report/', '/admin/report//', '//admin/report', '/admin//report'],
  ...['/admin%2Freport', '/admin%2freport', '/admin/report%2F', '/admin%252Freport'],
  ...['/x/../admin/report', '/admin/x/../report', '/%2e%2e/admin/report', '/admin/%2E%2E/admin/report'],
  ...['/admin/./report', '/./admin/report', '/admin/report/.', '/admin/report.'],
  ...['/admin/report%00', '/admin%00/report', '/admin/report%00.json'],
  ...['/admin%EF%BC%8Freport', '/admin%E2%88%95report', '/%EF%BD%81dmin/report', '/admin/r%65port', '/%61dmin/report'],
  ...['/admin/report%20', '/admin/report;x=1', '/admin\\report', '/admin/report?x=1', '/admin/report#x'],
  ...['http://127.0.0.1/admin/report', 'http://127.0.0.1//admin/report', '*'],
];

/** The ways of writing the path that reach the route, as Express routes them; every other one gets 404. */
const REACHES_ROUTE = new Set([
  ...[GUARDED_PATH, '/ADMIN/Report', '/admin/report/', '/admin/report?x=1', '/admin/report#x'],
  'http://127.0.0.1/admin/report',
]);

const record = (req: ServerRequest, seen: Seen) => {
  const request = req as SeenRequest;
  request.seen = { ...request.seen, ...seen };
  return request.seen;
};

/** A server whose IP filter and auth guard one path, as FrontMCP guards an `@HttpRoute`. */
function guardOnePath(host: HostServerAdapter): void {
  host.registerMiddleware(
    '',
    sdkHttpHandler((req, _res, next) => {
      record(req, { root: req.path });
      next();
    }),
  );
  host.registerMiddleware(
    '/admin',
    sdkHttpHandler((req, res, next) => {
      const seen = record(req, { auth: `${(req as SeenRequest).baseUrl ?? ''}${req.path}` });
      if (req.headers['authorization'] !== ALLOWED.authorization) return res.status(401).json({ seen });
      next();
    }),
  );
  const checkClientIp: CheckClientIpFn = async (req) => {
    const seen = record(req, { ipFilter: req.path });
    if (req.headers['x-client-ip'] === ALLOWED_CLIENT) return undefined;
    const refusal: HttpOutput = { kind: 'json', status: 403, body: { seen }, contentType: 'application/json' };
    return refusal;
  };
  const report = wrapWithIpFilter((req, res) => {
    res.status(200).json({ seen: record(req, { route: req.path }) });
  }, checkClientIp);
  host.registerRoute('GET', GUARDED_PATH, sdkHttpHandler(report));
}

const OPTIONS = { security: { dnsRebindingProtection: { allowedHosts: ['127.0.0.1'] } } };

const HOSTS: Array<[string, () => HostServerAdapter]> = [
  ['the 1.x node:http host on Express 4', () => new NodeHttpHostAdapter(OPTIONS, { major: 4 })],
  ['the 1.x node:http host on Express 5', () => new NodeHttpHostAdapter(OPTIONS, { major: 5 })],
  ['the native node:http host', () => new NodeHttpHostAdapter(OPTIONS, { major: 5 }, { native: true })],
  ['the Express host, for reference', () => new ExpressHostAdapter(OPTIONS)],
];

describe.each(HOSTS)('%s', (_name, createHost) => {
  let host: HostServerAdapter;
  let port: number;

  beforeAll(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    host = createHost();
    guardOnePath(host);
    await host.start(0, '127.0.0.1');
    port = ((host as unknown as { listener: { server: http.Server } }).listener.server.address() as { port: number })
      .port;
  });

  afterAll(async () => {
    await host.stop();
    jest.restoreAllMocks();
  });

  const request = async (path: string, headers: Record<string, string> = {}) => {
    const answer = await send(port, {
      method: 'GET',
      path,
      headers: { host: '127.0.0.1', ...headers },
    } satisfies Exchange);
    let seen: Seen | undefined;
    try {
      seen = (JSON.parse(answer.body) as { seen?: Seen }).seen;
    } catch {
      seen = undefined;
    }
    return { status: answer.status, seen };
  };

  it('serves the guarded path to an allowed client', async () => {
    expect(await request(GUARDED_PATH, ALLOWED)).toEqual({
      status: 200,
      seen: { root: GUARDED_PATH, auth: GUARDED_PATH, ipFilter: GUARDED_PATH, route: GUARDED_PATH },
    });
  });

  it.each(PATH_VARIANTS)('lets the guards and the route see %s as one path', async (path) => {
    const refusedHost = await request(path, { ...ALLOWED, host: 'elsewhere.example.com' });
    const noAuth = await request(path, { 'x-client-ip': ALLOWED_CLIENT });
    const otherClient = await request(path, { authorization: ALLOWED.authorization, 'x-client-ip': '192.0.2.1' });
    const allowed = await request(path, ALLOWED);

    expect(refusedHost).toEqual({ status: 403, seen: undefined });
    expect(noAuth.status).not.toBe(200);
    expect(otherClient.status).not.toBe(200);
    expect(allowed.status).toBe(REACHES_ROUTE.has(path) ? 200 : 404);
    if (allowed.status === 200) {
      const { root, auth, ipFilter, route } = allowed.seen ?? {};
      expect([auth, ipFilter, route]).toEqual([root, root, root]);
    }
  });
});
