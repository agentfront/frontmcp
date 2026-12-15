/**
 * Workload identity platforms served over HTTPS on this machine, reached by an e2e server the way it reaches a public
 * one. Each hostname resolves, through wag-public-hosts.cjs, to a documentation-range address that the server's
 * private-address check accepts; the server's fetch goes through a forward proxy (NODE_USE_ENV_PROXY with HTTPS_PROXY,
 * as behind a corporate proxy), which tunnels each CONNECT to the local TLS server of that hostname; and the server
 * trusts the test CA through NODE_EXTRA_CA_CERTS. No production check is turned off.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import {
  createServer as createHttpServer,
  type Server as HttpServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { JWK } from 'jose';

/** A platform whose discovery and keys answer, under a certificate from the CA the server trusts. */
export const TLS_ISSUER = 'https://wip-tls.wag-registry.example.test';
/** A platform under a trusted certificate whose discovery answers 503. */
export const DOWN_ISSUER = 'https://wip-down.wag-registry.example.test';
/** A platform that would answer, under a certificate from a CA the server does not trust. */
export const UNTRUSTED_ISSUER = 'https://wip-untrusted.wag-registry.example.test';

/** Never routed (RFC 5737), and not a private address to the server's check. */
const PUBLIC_TEST_ADDRESS = '203.0.113.10';

export interface TlsIssuers {
  /** The server's environment: the DNS preload, the proxy and the CA. */
  env: Record<string, string>;
  /** Every HTTPS request the platforms answered, as `https://host/path`. */
  requests: string[];
  /** Every host:port the proxy was asked to tunnel to. */
  tunnels: string[];
  stop(): Promise<void>;
}

/** Start the platforms, serving `jwk` as the key of the trusted and untrusted ones. */
export async function startTlsIssuers(jwk: JWK): Promise<TlsIssuers> {
  const folder = mkdtempSync(join(tmpdir(), 'wag-tls-issuers-'));
  const requests: string[] = [];
  const tunnels: string[] = [];
  const trustedHosts = [hostOf(TLS_ISSUER), hostOf(DOWN_ISSUER)];
  const untrustedHost = hostOf(UNTRUSTED_ISSUER);

  const trustedCa = makeCa(folder, 'trusted-ca');
  const untrustedCa = makeCa(folder, 'untrusted-ca');
  const trusted = await listen(
    createHttpsServer(makeLeaf(folder, 'trusted', trustedCa, trustedHosts), platform(jwk, requests)),
  );
  const untrusted = await listen(
    createHttpsServer(makeLeaf(folder, 'untrusted', untrustedCa, [untrustedHost]), platform(jwk, requests)),
  );
  const portOf = new Map<string, number>([
    ...trustedHosts.map((host): [string, number] => [host, portOfServer(trusted)]),
    [untrustedHost, portOfServer(untrusted)],
  ]);

  const proxy = createHttpServer();
  const tunnelSockets = new Set<Socket>();
  proxy.on('connect', (request, clientSocket: Socket, head) => {
    const target = String(request.url);
    tunnels.push(target);
    const port = portOf.get(target.split(':')[0]);
    if (port === undefined) {
      clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const upstream = connect(port, '127.0.0.1', () => {
      tunnelSockets.add(upstream);
      tunnelSockets.add(clientSocket);
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  await listen(proxy);

  const preload = join(__dirname, 'wag-public-hosts.cjs');
  const publicHosts = [...portOf.keys()].map((host) => `${host}=${PUBLIC_TEST_ADDRESS}`).join(',');
  return {
    env: {
      NODE_OPTIONS: `${process.env['NODE_OPTIONS'] ?? ''} --require ${preload}`.trim(),
      WAG_E2E_PUBLIC_HOSTS: publicHosts,
      NODE_USE_ENV_PROXY: '1',
      HTTPS_PROXY: `http://127.0.0.1:${portOfServer(proxy)}`,
      NO_PROXY: 'localhost,127.0.0.1',
      NODE_EXTRA_CA_CERTS: trustedCa.certPath,
    },
    requests,
    tunnels,
    stop: async () => {
      for (const socket of tunnelSockets) socket.destroy();
      for (const server of [proxy, trusted, untrusted]) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      rmSync(folder, { recursive: true, force: true });
    },
  };
}

/** Discovery and keys for the hostname a request names; the down platform answers 503. */
function platform(jwk: JWK, requests: string[]) {
  return (request: IncomingMessage, response: ServerResponse) => {
    const issuer = `https://${request.headers.host}`;
    requests.push(`${issuer}${request.url}`);
    if (issuer === DOWN_ISSUER) {
      response.writeHead(503).end();
      return;
    }
    const documents: Record<string, unknown> = {
      '/.well-known/openid-configuration': { issuer, jwks_uri: `${issuer}/jwks` },
      '/jwks': { keys: [jwk] },
    };
    const document = documents[String(request.url)];
    if (document === undefined) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(document));
  };
}

interface Ca {
  certPath: string;
  keyPath: string;
}

function makeCa(folder: string, name: string): Ca {
  const certPath = join(folder, `${name}.pem`);
  const keyPath = join(folder, `${name}-key.pem`);
  openssl([
    'req',
    '-x509',
    ...EC_KEY,
    '-keyout',
    keyPath,
    '-out',
    certPath,
    '-days',
    '1',
    '-subj',
    `/CN=${name}`,
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign',
  ]);
  return { certPath, keyPath };
}

function makeLeaf(folder: string, name: string, ca: Ca, hostnames: string[]): { key: Buffer; cert: Buffer } {
  const keyPath = join(folder, `${name}-key.pem`);
  const requestPath = join(folder, `${name}.csr`);
  const certPath = join(folder, `${name}.pem`);
  const extensionsPath = join(folder, `${name}.ext`);
  openssl(['req', ...EC_KEY, '-keyout', keyPath, '-out', requestPath, '-subj', `/CN=${hostnames[0]}`]);
  const altNames = hostnames.map((hostname) => `DNS:${hostname}`).join(',');
  writeFileSync(extensionsPath, `subjectAltName=${altNames}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`);
  openssl([
    'x509',
    '-req',
    '-in',
    requestPath,
    '-CA',
    ca.certPath,
    '-CAkey',
    ca.keyPath,
    '-set_serial',
    String(Date.now()),
    '-out',
    certPath,
    '-days',
    '1',
    '-extfile',
    extensionsPath,
  ]);
  return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
}

const EC_KEY = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];

function openssl(args: string[]): void {
  execFileSync('openssl', args, { stdio: 'pipe' });
}

function hostOf(issuer: string): string {
  return new URL(issuer).hostname;
}

async function listen<T extends HttpServer | HttpsServer>(server: T): Promise<T> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

function portOfServer(server: HttpServer | HttpsServer): number {
  return (server.address() as AddressInfo).port;
}
