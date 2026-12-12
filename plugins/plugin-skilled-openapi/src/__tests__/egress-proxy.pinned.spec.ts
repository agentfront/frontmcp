/**
 * Through a real proxy, with undici's `ProxyAgent`: the proxy is asked to connect to the address the
 * outbound check approved, and the API still sees its own hostname in `Host`. The host is a `.test`
 * name, which no resolver answers, so only a request the proxy sent to the address arrives.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { createSecureServer, type Http2SecureServer } from 'node:http2';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tls from 'node:tls';

import { proxiedFetch } from '../executor/egress-proxy';

let api: Server;
let proxy: Server;
let apiPort: number;
let proxyUrl: string;
const apiRequests: IncomingHttpHeaders[] = [];
const connectTargets: string[] = [];
/** An address the proxy refuses to tunnel to, as one without a route to it would. */
const REFUSED_ADDRESS = '127.0.0.2';

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
  });
}

function close(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

beforeEach(() => {
  apiRequests.length = 0;
  connectTargets.length = 0;
});

beforeAll(async () => {
  api = createServer((request, response) => {
    apiRequests.push(request.headers);
    response.end('ok');
  });
  proxy = createServer();
  proxy.on('connect', (request, clientSocket: net.Socket, head: Buffer) => {
    const target = request.url ?? '';
    connectTargets.push(target);
    if (target.startsWith(REFUSED_ADDRESS)) {
      clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const separator = target.lastIndexOf(':');
    const upstream = net.connect(Number(target.slice(separator + 1)), target.slice(0, separator), () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  apiPort = await listen(api);
  proxyUrl = `http://127.0.0.1:${await listen(proxy)}`;
});

afterAll(async () => {
  await close(proxy);
  await close(api);
});

it('connects through the proxy to the checked address, with the hostname in Host', async () => {
  const send = await proxiedFetch(proxyUrl, [{ address: '127.0.0.1', family: 4 }]);

  const response = await send(`http://api.pinned.test:${apiPort}/v1/items`);

  expect(await response.text()).toBe('ok');
  expect(connectTargets).toEqual([`127.0.0.1:${apiPort}`]);
  expect(apiRequests).toEqual([expect.objectContaining({ host: `api.pinned.test:${apiPort}` })]);
});

it('moves to the next approved address when the proxy refuses the tunnel to the first', async () => {
  const send = await proxiedFetch(proxyUrl, [
    { address: REFUSED_ADDRESS, family: 4 },
    { address: '127.0.0.1', family: 4 },
  ]);

  const response = await send(`http://fallback.pinned.test:${apiPort}/v1/items`);

  expect(await response.text()).toBe('ok');
  expect(connectTargets).toEqual([`${REFUSED_ADDRESS}:${apiPort}`, `127.0.0.1:${apiPort}`]);
  expect(apiRequests).toEqual([expect.objectContaining({ host: `fallback.pinned.test:${apiPort}` })]);
});

/** A certificate for `hostnames` and its key, made with the openssl CLI. */
function selfSignedCertificate(hostnames: string[]): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), 'egress-proxy-tls-'));
  try {
    const [keyFile, certFile] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];
    const subjectAltName = hostnames.map((hostname) => `DNS:${hostname}`).join(',');
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1']
        .concat(['-subj', `/CN=${hostnames[0]}`, '-addext', `subjectAltName=${subjectAltName}`])
        .concat(['-keyout', keyFile, '-out', certFile]),
      { stdio: 'ignore' },
    );
    return { key: readFileSync(keyFile, 'utf8'), cert: readFileSync(certFile, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('an HTTPS API that offers HTTP/2', () => {
  let secureApi: Http2SecureServer;
  let securePort: number;
  let defaultCertificates: string[];
  const sockets = new Set<net.Socket>();

  beforeAll(async () => {
    const { key, cert } = selfSignedCertificate(['api.pinned.test', 'localhost']);
    defaultCertificates = tls.getCACertificates('default');
    tls.setDefaultCACertificates([...defaultCertificates, cert]);
    secureApi = createSecureServer({ key, cert, allowHTTP1: true }, (request, response) =>
      response.end(`HTTP/${request.httpVersion}`),
    );
    secureApi.on('secureConnection', (socket: net.Socket) => sockets.add(socket));
    await new Promise<void>((resolve) => secureApi.listen(0, '127.0.0.1', resolve));
    securePort = (secureApi.address() as net.AddressInfo).port;
  });

  afterAll(async () => {
    tls.setDefaultCACertificates(defaultCertificates);
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => secureApi.close(resolve));
  });

  it.each([
    ['pinned to a checked address', 'api.pinned.test', [{ address: '127.0.0.1', family: 4 }]],
    ['with its host sent as it is', 'localhost', []],
  ])('is reached over HTTP/1.1 through the proxy, %s', async (_label, hostname, addresses) => {
    const send = await proxiedFetch(proxyUrl, addresses);

    const response = await send(`https://${hostname}:${securePort}/`);

    expect(await response.text()).toBe('HTTP/1.1');
  });
});
