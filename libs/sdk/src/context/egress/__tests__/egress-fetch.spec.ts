/**
 * `this.fetch()`'s send checks each connection it opens (#1645, BC2-028): the host, then the addresses its DNS answer
 * holds, on every redirect hop, and connects to the addresses it checked. Where fetch goes through a dispatcher of its
 * own (a proxy), each hop is checked before it is sent instead.
 */
import { execFileSync } from 'node:child_process';
import type * as Dns from 'node:dns';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createSecureServer, type Http2SecureServer } from 'node:http2';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tls from 'node:tls';

import { EgressDeniedError } from '../../../errors';
import { egressCheckedSend, egressSendFor } from '../egress-fetch';

const dns = jest.requireActual<typeof Dns>('node:dns');
let ownDispatcher = false;

jest.mock('@frontmcp/auth', () => ({
  ...jest.requireActual('@frontmcp/auth'),
  fetchHasOwnDispatcher: () => ownDispatcher,
}));

const LOCAL_NAMES = ['internal.test', 'first.test', 'second.test'];

let upstream: Server;
let port: number;
let firstChunkReceived: () => void = () => undefined;

beforeAll(async () => {
  upstream = createServer((request, response) => {
    if (request.url === '/to-second') response.writeHead(302, { location: `http://second.test:${port}/ok` }).end();
    else if (request.url === '/to-data') response.writeHead(302, { location: 'data:text/plain,x' }).end();
    else if (request.url === '/post-to-get') response.writeHead(302, { location: '/temporary' }).end();
    else if (request.url === '/temporary') response.writeHead(307, { location: '/ok' }).end();
    else if (request.url === '/upload') {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => {
        if (chunks.push(chunk) === 1) firstChunkReceived();
      });
      request.on('end', () => response.end(`got ${Buffer.concat(chunks).toString()}`));
    } else response.end(`ok ${request.method} ${request.headers.host}`);
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  port = (upstream.address() as AddressInfo).port;
  const realLookup = dns.lookup;
  jest.spyOn(dns, 'lookup').mockImplementation(((hostname: string, options: unknown, callback: unknown) => {
    if (!LOCAL_NAMES.includes(hostname))
      return (realLookup as (...args: unknown[]) => void)(hostname, options, callback);
    (callback as (error: null, addresses: Dns.LookupAddress[]) => void)(null, [{ address: '127.0.0.1', family: 4 }]);
  }) as typeof Dns.lookup);
  jest
    .spyOn(dns.promises, 'lookup')
    .mockImplementation((async () => [{ address: '127.0.0.1', family: 4 }]) as unknown as typeof Dns.promises.lookup);
});

afterAll(async () => {
  jest.restoreAllMocks();
  await new Promise((resolve) => upstream.close(resolve));
});

describe.each([
  ['an agent that pins connections', false],
  ['a dispatcher of its own (each hop checked first)', true],
])('egressSendFor() through %s', (_label, throughOwnDispatcher) => {
  beforeEach(() => {
    ownDispatcher = throughOwnDispatcher;
  });

  it('refuses a loopback IP literal by default, with EGRESS_DENIED', async () => {
    const refusal = egressSendFor({})(`http://127.0.0.1:${port}/`, {});

    await expect(refusal).rejects.toBeInstanceOf(EgressDeniedError);
    await expect(refusal).rejects.toMatchObject({ code: 'EGRESS_DENIED' });
  });

  it('refuses a name that resolves to a loopback address', async () => {
    await expect(egressSendFor({})(`http://internal.test:${port}/`, {})).rejects.toMatchObject({
      code: 'EGRESS_DENIED',
      message: expect.stringContaining('internal.test resolves to 127.0.0.1, a loopback address'),
    });
  });

  it('reaches it with allowPrivate, keeping the name in Host', async () => {
    const response = await egressSendFor({ allowPrivate: true })(`http://internal.test:${port}/`, {
      method: 'POST',
      body: 'x',
    });

    expect(await response.text()).toBe(`ok POST internal.test:${port}`);
  });

  it('checks each redirect hop: a host the allow list names may not redirect to one it does not', async () => {
    await expect(
      egressSendFor({ allow: ['first.test'] })(`http://first.test:${port}/to-second`, {}),
    ).rejects.toMatchObject({
      code: 'EGRESS_DENIED',
      message: expect.stringContaining('second.test'),
    });
  });

  it('follows a redirect to an allowed hop', async () => {
    const response = await egressSendFor({ allow: ['first.test', 'second.test'] })(
      `http://first.test:${port}/to-second`,
      {},
    );

    expect(await response.text()).toBe(`ok GET second.test:${port}`);
  });

  it('refuses a redirect to a URL that is not http or https', async () => {
    await expect(egressSendFor({ allowPrivate: true })(`http://first.test:${port}/to-data`, {})).rejects.toMatchObject({
      code: 'EGRESS_DENIED',
      message: expect.stringContaining('it requests http and https URLs only'),
    });
  });

  it('refuses a host the allow list names when it resolves to an address a deny entry lists', async () => {
    await expect(
      egressSendFor({ allow: ['internal.test'], deny: ['127.0.0.0/8'] })(`http://internal.test:${port}/`, {}),
    ).rejects.toMatchObject({
      code: 'EGRESS_DENIED',
      message: expect.stringContaining('internal.test resolves to 127.0.0.1, listed in fetch.egress.deny'),
    });
  });

  it('drops the body when a redirect turns the request into a GET, also across a later 307', async () => {
    const response = await egressSendFor({ allowPrivate: true })(`http://internal.test:${port}/post-to-get`, {
      method: 'POST',
      body: 'x',
    });

    expect(await response.text()).toBe(`ok GET internal.test:${port}`);
  });

  it('replays an in-memory body on a 307', async () => {
    const response = await egressSendFor({ allowPrivate: true })(`http://internal.test:${port}/temporary`, {
      method: 'PUT',
      body: 'x',
    });

    expect(await response.text()).toBe(`ok PUT internal.test:${port}`);
  });

  it('streams an upload: the upstream gets its first bytes before the producer finishes', async () => {
    const received = new Promise<void>((resolve) => (firstChunkReceived = resolve));
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode('first,'));
        await received;
        controller.enqueue(encoder.encode('second'));
        controller.close();
      },
    });
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('the upload was held back until its producer finished')), 3000),
    );

    const response = await Promise.race([
      egressSendFor({ allowPrivate: true })(`http://internal.test:${port}/upload`, {
        method: 'POST',
        body,
        duplex: 'half',
      } as RequestInit),
      timeout,
    ]);

    expect(await response.text()).toBe('got first,second');
  });

  it('fails, as fetch does, to follow a 307 with a body sent as a stream', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('x'));
        controller.close();
      },
    });

    await expect(
      egressSendFor({ allowPrivate: true })(`http://internal.test:${port}/temporary`, {
        method: 'POST',
        body,
        duplex: 'half',
      } as RequestInit),
    ).rejects.toMatchObject({ name: 'TypeError' });
  });

  it('refuses what a deny entry lists, over allowPrivate', async () => {
    await expect(
      egressSendFor({ allowPrivate: true, deny: ['127.0.0.0/8'] })(`http://internal.test:${port}/`, {}),
    ).rejects.toMatchObject({ code: 'EGRESS_DENIED', message: expect.stringContaining('fetch.egress.deny') });
  });
});

describe('the scheme of a URL', () => {
  const REFUSED = { code: 'EGRESS_DENIED', message: expect.stringContaining('http and https URLs only') };
  const urls = ['data:text/plain,inline', 'blob:nodedata:0b0f', 'about:blank'];

  it.each(urls)('is http or https, so %s is refused', async (url) => {
    await expect(egressSendFor({ allowPrivate: true })(url, {})).rejects.toMatchObject(REFUSED);
    await expect(egressSendFor({ allow: ['*.test'], strict: true })(url, {})).rejects.toMatchObject(REFUSED);
  });

  it('is checked for a send that pins its destination itself', async () => {
    const send = jest.fn(async () => new Response('sent'));
    const checked = egressCheckedSend({}, send);

    expect(() => checked('data:text/plain,inline', {})).toThrow('http and https URLs only');
    expect(await (await checked('https://files.test/', {})).text()).toBe('sent');
    expect(send).toHaveBeenCalledTimes(1);
  });
});

it('keeps one send per options object', () => {
  const options = { allowPrivate: true };

  expect(egressSendFor(options)).toBe(egressSendFor(options));
  expect(egressSendFor(undefined)).toBe(egressSendFor(undefined));
});

describe('fetch.egress.strict (#1843)', () => {
  // A send decides once whether it can pin, so each test builds its own options object
  const strict = () => ({ allowPrivate: true, strict: true });

  beforeEach(() => {
    ownDispatcher = false;
  });

  it('reaches a name over a connection pinned to the checked addresses', async () => {
    const response = await egressSendFor(strict())(`http://internal.test:${port}/`, {});

    expect(await response.text()).toBe(`ok GET internal.test:${port}`);
  });

  it('refuses a name it cannot pin behind a dispatcher of its own (a proxy), and sends nothing', async () => {
    ownDispatcher = true;
    const sent = jest.spyOn(globalThis, 'fetch');

    await expect(egressSendFor(strict())(`http://internal.test:${port}/`, {})).rejects.toMatchObject({
      code: 'EGRESS_DENIED',
      message: expect.stringContaining('fetch.egress.strict refuses a connection it cannot pin'),
    });
    expect(sent).not.toHaveBeenCalled();
    sent.mockRestore();
  });

  it('refuses a name it cannot pin when the request passes its own dispatcher', async () => {
    const Agent = require('undici/lib/dispatcher/agent.js') as new () => { close(): Promise<void> };
    const dispatcher = new Agent();
    try {
      await expect(
        egressSendFor(strict())(`http://internal.test:${port}/`, { dispatcher } as RequestInit),
      ).rejects.toMatchObject({ code: 'EGRESS_DENIED', message: expect.stringContaining('fetch.egress.strict') });
    } finally {
      await dispatcher.close();
    }
  });

  it('still reaches a host an allow entry names, and an allowed IP literal, without pinning', async () => {
    ownDispatcher = true;
    const named = await egressSendFor({ allow: ['internal.test'], strict: true })(`http://internal.test:${port}/`, {});
    const literal = await egressSendFor(strict())(`http://127.0.0.1:${port}/`, {});

    expect(await named.text()).toBe(`ok GET internal.test:${port}`);
    expect(await literal.text()).toBe(`ok GET 127.0.0.1:${port}`);
  });

  it('refuses a redirect hop to a name it cannot pin', async () => {
    ownDispatcher = true;

    await expect(
      egressSendFor({ allow: ['first.test'], allowPrivate: true, strict: true })(
        `http://first.test:${port}/to-second`,
        {},
      ),
    ).rejects.toMatchObject({ code: 'EGRESS_DENIED', message: expect.stringContaining('second.test') });
  });

  it('leaves the per-hop check as it was without strict', async () => {
    ownDispatcher = true;
    const response = await egressSendFor({ allowPrivate: true })(`http://internal.test:${port}/`, {});

    expect(await response.text()).toBe(`ok GET internal.test:${port}`);
  });
});

/** A certificate for `hostname` and its key, made with the openssl CLI. */
function selfSignedCertificate(hostname: string): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), 'egress-tls-'));
  try {
    const [keyFile, certFile] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1']
        .concat(['-subj', `/CN=${hostname}`, '-addext', `subjectAltName=DNS:${hostname}`])
        .concat(['-keyout', keyFile, '-out', certFile]),
      { stdio: 'ignore' },
    );
    return { key: readFileSync(keyFile, 'utf8'), cert: readFileSync(certFile, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('an HTTPS upstream that offers HTTP/2', () => {
  let secureUpstream: Http2SecureServer;
  let securePort: number;
  let defaultCertificates: string[];
  const sockets = new Set<Socket>();

  beforeAll(async () => {
    const { key, cert } = selfSignedCertificate('internal.test');
    defaultCertificates = tls.getCACertificates('default');
    tls.setDefaultCACertificates([...defaultCertificates, cert]);
    secureUpstream = createSecureServer({ key, cert, allowHTTP1: true }, (request, response) =>
      response.end(`HTTP/${request.httpVersion}`),
    );
    secureUpstream.on('secureConnection', (socket: Socket) => sockets.add(socket));
    await new Promise<void>((resolve) => secureUpstream.listen(0, '127.0.0.1', resolve));
    securePort = (secureUpstream.address() as AddressInfo).port;
  });

  beforeEach(() => {
    ownDispatcher = false;
  });

  afterAll(async () => {
    tls.setDefaultCACertificates(defaultCertificates);
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => secureUpstream.close(resolve));
  });

  it('is reached over HTTP/1.1 on a pinned connection, as fetch reaches it', async () => {
    const response = await egressSendFor({ allowPrivate: true })(`https://internal.test:${securePort}/`, {});

    expect(await response.text()).toBe('HTTP/1.1');
  });
});
