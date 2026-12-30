/** Where `this.fetch()` may connect once a server sets `fetch.egress`; without it, it connects anywhere. */
import 'reflect-metadata';

import * as dns from 'node:dns';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

import { createMockLogger } from '../../../__test-utils__/fixtures/flow.fixtures';
import {
  outboundFetchOptionsSchema,
  type FetchEgressOptionsInterface,
} from '../../../common/types/options/outbound-fetch';
import { FrontMcpContext } from '../../frontmcp-context';

interface Received {
  url?: string;
  method?: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

describe('this.fetch() with fetch.egress', () => {
  let server: http.Server;
  let port: number;
  let received: Received[];
  const logger = createMockLogger();

  beforeAll(async () => {
    server = http.createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += chunk;
      const { url, method, headers } = request;
      received.push({ url, method, headers, body });
      const [, status, location] = /^\/(\d{3})\?to=(.*)$/.exec(url ?? '') ?? [];
      if (status) response.writeHead(Number(status), { location: decodeURIComponent(location) }).end();
      else response.writeHead(200, { 'content-type': 'text/plain' }).end(`answer to ${method}`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  beforeEach(() => {
    received = [];
    jest.mocked(logger.warn).mockClear();
    const answers: Record<string, string[]> = {
      'shop.test': ['127.0.0.1'],
      'mixed.test': ['203.0.113.7', '10.0.0.8'],
      'nat64.test': ['64:ff9b::7f00:1'],
    };
    jest.spyOn(dns.promises, 'lookup').mockImplementation((async (name: string) => {
      if (!answers[name]) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: 'ENOTFOUND' });
      return answers[name].map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    }) as unknown as typeof dns.promises.lookup);
  });

  afterEach(() => jest.restoreAllMocks());
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  function contextOf(egress?: FetchEgressOptionsInterface) {
    const context = new FrontMcpContext({
      sessionId: 's',
      scopeId: 'root',
      config: outboundFetchOptionsSchema.parse({ egress }),
    } as ConstructorParameters<typeof FrontMcpContext>[0]);
    context.setScope({ id: 'root', logger });
    return context;
  }
  const send = (egress: FetchEgressOptionsInterface | undefined, url: string, init?: RequestInit) =>
    contextOf(egress).fetch(url.replace(':port', `:${port}`), init);

  it('sends to a loopback address without it, and names the setting once', async () => {
    const context = contextOf();
    for (let request = 0; request < 2; request += 1) {
      expect(await (await context.fetch(`http://127.0.0.1:${port}/`)).text()).toBe('answer to GET');
    }
    expect(jest.mocked(logger.warn).mock.calls).toEqual([[expect.stringContaining('Set fetch: { egress: {} }')]]);
  });

  it.each([
    'http://127.0.0.1:port/',
    'http://2130706433:port/',
    'http://[::1]:port/',
    'http://[::ffff:127.0.0.1]:port/',
    'http://localhost:port/',
    'http://LOCALHOST.:port/',
    'http://10.1.2.3/',
    'http://169.254.169.254/latest',
    'http://metadata.google.internal/',
    'http://shop.test:port/',
    'http://mixed.test:port/',
    'http://nat64.test:port/',
    'data:text/plain,x',
  ])('refuses %s with the defaults', async (url) => {
    await expect(send({}, url)).rejects.toMatchObject({ code: 'EGRESS_DENIED' });
    expect(received).toEqual([]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each<[string, FetchEgressOptionsInterface, string]>([
    ['allowPrivate', { allowPrivate: true }, 'http://127.0.0.1:port/'],
    ['allowPrivate, for a name', { allowPrivate: true }, 'http://shop.test:port/'],
    ['the address in allow', { allow: ['127.0.0.0/8'] }, 'http://shop.test:port/'],
  ])('sends with %s', async (_name, egress, url) => {
    const response = await send(egress, url);
    expect(await response.text()).toBe('answer to GET');
    expect(response).toMatchObject({ ok: true, redirected: false, url: url.replace(':port', `:${port}`) });
  });

  it.each<[string, FetchEgressOptionsInterface, string]>([
    ['a metadata address with allowPrivate', { allowPrivate: true }, 'http://169.254.169.254/'],
    ['an address in deny', { allowPrivate: true, deny: ['127.0.0.1'] }, 'http://127.0.0.1:port/'],
    ['a name in deny', { allowPrivate: true, deny: ['*.test'] }, 'http://shop.test:port/'],
    [
      'an allowed name with an address in deny',
      { allow: ['shop.test'], deny: ['127.0.0.0/8'] },
      'http://shop.test:port/',
    ],
  ])('refuses %s', async (_name, egress, url) => {
    await expect(send(egress, url)).rejects.toMatchObject({ code: 'EGRESS_DENIED' });
    expect(received).toEqual([]);
  });

  it('checks each redirect, and connects to the addresses that it checked', async () => {
    const egress = { allow: ['127.0.0.1/32'] };
    const redirect = (to: string) => `http://shop.test:port/302?to=${encodeURIComponent(to)}`;

    await expect(send(egress, redirect('http://169.254.169.254/'))).rejects.toMatchObject({ code: 'EGRESS_DENIED' });
    await expect(send(egress, redirect('http://mixed.test/'))).rejects.toMatchObject({ code: 'EGRESS_DENIED' });
    await expect(send(egress, redirect('file:///etc/hosts'))).rejects.toMatchObject({ code: 'EGRESS_DENIED' });
    const response = await send(egress, redirect(`http://127.0.0.1:${port}/next`), {
      headers: { authorization: 'a', 'x-own': 'b' },
    });
    expect(response).toMatchObject({ redirected: true, url: `http://127.0.0.1:${port}/next` });
    expect(received.at(-1)).toMatchObject({ url: '/next', headers: { 'x-own': 'b' } });
    expect(received.at(-1)?.headers).not.toHaveProperty('authorization');
    expect(received.at(-2)?.headers).toMatchObject({ host: `shop.test:${port}`, authorization: 'a' });
  });

  it('follows, returns or refuses a redirect as the request says', async () => {
    const egress = { allowPrivate: true };
    const to = encodeURIComponent('/next');
    const post = { method: 'POST', body: 'order' };

    await send(egress, `http://shop.test:port/307?to=${to}`, post);
    expect(received.at(-1)).toMatchObject({ method: 'POST', body: 'order' });
    await send(egress, `http://shop.test:port/303?to=${to}`, post);
    expect(received.at(-1)).toMatchObject({ method: 'GET', body: '' });
    expect((await send(egress, `http://shop.test:port/302?to=${to}`, { redirect: 'manual' })).status).toBe(302);
    await expect(send(egress, `http://shop.test:port/302?to=${to}`, { redirect: 'error' })).rejects.toThrow(
      'redirects',
    );
    await expect(
      send(egress, `http://shop.test:port/302?to=${encodeURIComponent('/302?to=%2F302')}`),
    ).resolves.toBeDefined();
  });

  it('sends a body of any kind', async () => {
    const form = new FormData();
    form.set('name', 'value');
    const stream = new Response('streamed').body;
    const egress = { allowPrivate: true };

    await send(egress, 'http://shop.test:port/', { method: 'POST', body: form });
    expect(received.at(-1)?.body).toContain('name="name"');
    expect(received.at(-1)?.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
    await send(egress, 'http://shop.test:port/', { method: 'POST', body: stream, duplex: 'half' } as RequestInit);
    expect(received.at(-1)?.body).toBe('streamed');
    await contextOf(egress).fetch(new Request(`http://shop.test:${port}/`, { method: 'PUT', body: 'text' }));
    expect(received.at(-1)).toMatchObject({ method: 'PUT', body: 'text' });
  });

  it('fails for a name without an address, and for an aborted request', async () => {
    await expect(send({}, 'http://unknown.test/')).rejects.toThrow('fetch failed');
    await expect(
      send({ allowPrivate: true }, 'http://shop.test:port/', { signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    expect(received).toEqual([]);
  });

  it('refuses a connection that it cannot pin with strict', async () => {
    const egress = { allowPrivate: true, strict: true };
    const init = { dispatcher: { dispatch: () => true } } as RequestInit;
    await expect(send(egress, 'http://shop.test:port/', init)).rejects.toThrow('fetch.egress.strict');
    await expect(send(egress, 'http://shop.test:port/')).resolves.toMatchObject({ status: 200 });
  });

  it.each(['http://shop.test', 'shop.test:80', '10.0.0.0/255.0.0.0', '10.0.0.0/33', '*', ''])(
    'does not take %p as an entry',
    (entry) => {
      expect(() => outboundFetchOptionsSchema.parse({ egress: { allow: [entry] } })).toThrow('is not a host name');
    },
  );
});
