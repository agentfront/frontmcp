/**
 * The names a server answers to when the application's own `http.Server` runs FrontMCP's request listener: with
 * `dnsRebindingProtection.embedded`, that server's address decides, as the bind address of `bootstrap()` does.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

import { resetRuntimeContext } from '@frontmcp/utils';

import { App, LogLevel, type FrontMcpConfigInput } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { ExpressHostAdapter } from '../adapters/express.host.adapter';

@App({ id: 'notes', name: 'Notes' })
class NotesApp {}

const EMBEDDED = { security: { dnsRebindingProtection: { embedded: true } } };
const closers: Array<() => Promise<unknown>> = [];

let warn: jest.SpyInstance;

beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  warn.mockRestore();
  for (const name of ['FRONTMCP_PUBLIC_URL', 'FRONTMCP_DEPLOYMENT_MODE']) delete process.env[name];
  resetRuntimeContext();
  for (const close of closers.splice(0)) await close();
});

/** The status a liveness probe gets from a listener on `address`, sent with these headers. */
async function probing(http_: FrontMcpConfigInput['http'], address = '127.0.0.1') {
  const listener = await FrontMcpInstance.createRequestListener({
    info: { name: 'notes', version: '1.0.0' },
    logging: { level: LogLevel.Off },
    apps: [NotesApp],
    http: http_,
  } as FrontMcpConfigInput);
  const server = http.createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, address, resolve));
  const { port } = server.address() as AddressInfo;
  closers.push(async () => {
    await new Promise((resolve) => server.close(resolve));
    await listener.close();
  });
  return (headers: Record<string, string>) =>
    new Promise<number | undefined>((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: '/healthz', headers, agent: false }, (response) => {
          response.resume();
          resolve(response.statusCode);
        })
        .on('error', reject);
    });
}

async function statusesOf(
  probe: Awaited<ReturnType<typeof probing>>,
  headers: Array<Record<string, string>>,
): Promise<Array<number | undefined>> {
  const statuses: Array<number | undefined> = [];
  for (const each of headers) statuses.push(await probe(each));
  return statuses;
}

const warnings = () =>
  warn.mock.calls.filter(([message]) => String(message).includes('dnsRebindingProtection.embedded'));

describe.each<[string, FrontMcpConfigInput['http']]>([
  ['the built-in host', {}],
  [
    'the Express host',
    {
      hostFactory: (_config: unknown, options: never) => new ExpressHostAdapter(options),
    } as FrontMcpConfigInput['http'],
  ],
])('a request listener of %s', (_label, host) => {
  it('answers its loopback names, at any port, on a server that listens on loopback', async () => {
    const probe = await probing({ ...host, ...EMBEDDED });

    expect(
      await statusesOf(probe, [
        { host: 'localhost:5173' },
        { host: '127.0.0.1' },
        { host: '[::1]:3000' },
        { host: 'localhost:80', origin: 'http://localhost' },
        { host: 'localhost:80', origin: 'https://localhost:80' },
        { host: 'localhost:5173', origin: 'http://localhost:5173' },
      ]),
    ).toEqual([200, 200, 200, 200, 200, 200]);
    expect(
      await statusesOf(probe, [
        { host: 'notes.test' },
        { host: 'localhost', 'x-forwarded-host': 'notes.test' },
        { host: 'localhost', origin: 'https://notes.test' },
      ]),
    ).toEqual([403, 403, 403]);
    expect(warnings()).toEqual([]);
  });

  it('answers the allowed hosts and origins, the CORS origins and the host of FRONTMCP_PUBLIC_URL too', async () => {
    process.env['FRONTMCP_PUBLIC_URL'] = 'https://public.test';
    const withCors = await probing({ ...host, ...EMBEDDED, cors: { origin: ['https://app.test'] } });
    const withLists = await probing({
      ...host,
      security: { dnsRebindingProtection: { allowedHosts: ['notes.test'], allowedOrigins: ['https://notes.test'] } },
    });

    expect(
      await statusesOf(withCors, [
        { host: 'public.test' },
        { host: 'localhost', 'x-forwarded-host': 'public.test' },
        { host: 'localhost', origin: 'https://app.test' },
      ]),
    ).toEqual([200, 200, 200]);
    expect(
      await statusesOf(withLists, [{ host: 'notes.test', origin: 'https://notes.test' }, { host: 'localhost' }]),
    ).toEqual([200, 403]);
  });

  it('answers any name where it cannot know its own: another address, a serverless platform, or the check off', async () => {
    const onEveryAddress = await probing({ ...host, ...EMBEDDED }, '0.0.0.0');
    const unchecked = await probing({ ...host, security: { dnsRebindingProtection: { enabled: false } } });
    process.env['FRONTMCP_DEPLOYMENT_MODE'] = 'serverless';
    resetRuntimeContext();
    const serverless = await probing({ ...host, ...EMBEDDED });

    const named = [{ host: 'notes.test' }];
    expect(await statusesOf(serverless, named)).toEqual([200]);
    delete process.env['FRONTMCP_DEPLOYMENT_MODE'];
    resetRuntimeContext();
    expect(await statusesOf(onEveryAddress, named)).toEqual([200]);
    expect(await statusesOf(unchecked, named)).toEqual([200]);
  });

  it('answers any name on loopback without the setting, and names the setting once', async () => {
    const probe = await probing(host);

    expect(await statusesOf(probe, [{ host: 'notes.test' }, { host: 'localhost' }])).toEqual([200, 200]);
    expect(warnings()).toHaveLength(1);
  });

  it('says nothing where the check is off, or the server listens on another address', async () => {
    const unchecked = await probing({ ...host, security: { dnsRebindingProtection: { enabled: false } } });
    const onEveryAddress = await probing(host, '0.0.0.0');

    await statusesOf(unchecked, [{ host: 'notes.test' }]);
    await statusesOf(onEveryAddress, [{ host: 'notes.test' }]);

    expect(warnings()).toEqual([]);
  });
});
