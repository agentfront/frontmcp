/**
 * Workload identity platforms served over HTTPS on this machine, reached by an e2e server the way it reaches a public
 * one, through wag-public-hosts.cjs: each hostname resolves to a documentation-range address that the server's
 * private-address check accepts, and the pinned fetch's connection to that address on port 443 goes to the local TLS
 * server of that hostname. The hostname stays the SNI, and the server trusts the test CA through NODE_EXTRA_CA_CERTS,
 * so the certificate checks run. No production check is turned off, and no proxy is involved.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecureContext, type SecureContext } from 'node:tls';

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
  /** The server's environment: the DNS and connect preload, and the CA. */
  env: Record<string, string>;
  /** Every HTTPS request the platforms answered, as `https://host/path`. */
  requests: string[];
  /** The SNI hostname of every TLS handshake the local platforms saw, trusted or not. */
  handshakes: string[];
  stop(): Promise<void>;
}

/** Start the platforms, serving `jwk` as the key of the trusted and untrusted ones. */
export async function startTlsIssuers(jwk: JWK): Promise<TlsIssuers> {
  const folder = mkdtempSync(join(tmpdir(), 'wag-tls-issuers-'));
  const requests: string[] = [];
  const handshakes: string[] = [];
  const trustedHosts = [hostOf(TLS_ISSUER), hostOf(DOWN_ISSUER)];
  const untrustedHost = hostOf(UNTRUSTED_ISSUER);

  const trustedCa = makeCa(folder, 'trusted-ca');
  const untrustedCa = makeCa(folder, 'untrusted-ca');
  const serve = async (certificate: { key: Buffer; cert: Buffer }) => {
    const context = createSecureContext(certificate);
    const options = {
      ...certificate,
      SNICallback: (servername: string, done: (error: Error | null, context: SecureContext) => void) => {
        handshakes.push(servername);
        done(null, context);
      },
    };
    return listen(createHttpsServer(options, platform(jwk, requests)));
  };
  const trusted = await serve(makeLeaf(folder, 'trusted', trustedCa, trustedHosts));
  const untrusted = await serve(makeLeaf(folder, 'untrusted', untrustedCa, [untrustedHost]));
  const portOf = new Map<string, number>([
    ...trustedHosts.map((host): [string, number] => [host, portOfServer(trusted)]),
    [untrustedHost, portOfServer(untrusted)],
  ]);

  const preload = join(__dirname, 'wag-public-hosts.cjs');
  const hosts = [...portOf.keys()];
  return {
    env: {
      NODE_OPTIONS: `${process.env['NODE_OPTIONS'] ?? ''} --require ${preload}`.trim(),
      WAG_E2E_PUBLIC_HOSTS: hosts.map((host) => `${host}=${PUBLIC_TEST_ADDRESS}`).join(','),
      WAG_E2E_LOCAL_TLS_PORTS: hosts.map((host) => `${host}=${portOf.get(host)}`).join(','),
      NODE_EXTRA_CA_CERTS: trustedCa.certPath,
    },
    requests,
    handshakes,
    stop: async () => {
      for (const server of [trusted, untrusted]) {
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

/** A certificate authority of its own, whose files are in `folder`. */
export function makeCa(folder: string, name: string): Ca {
  const certPath = join(folder, `${name}.pem`);
  const keyPath = join(folder, `${name}-key.pem`);
  openssl([
    'req',
    '-x509',
    '-sha256',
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

/** A server certificate of `ca` for these hostnames. */
export function makeLeaf(folder: string, name: string, ca: Ca, hostnames: string[]): { key: Buffer; cert: Buffer } {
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
    '-sha256',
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

const EC_KEY = [
  '-newkey',
  'ec',
  '-pkeyopt',
  'ec_paramgen_curve:prime256v1',
  // LibreSSL writes the curve out otherwise, and Node refuses such a key
  '-pkeyopt',
  'ec_param_enc:named_curve',
  '-nodes',
];

function openssl(args: string[]): void {
  execFileSync('openssl', args, { stdio: 'pipe' });
}

function hostOf(issuer: string): string {
  return new URL(issuer).hostname;
}

async function listen(server: HttpsServer): Promise<HttpsServer> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

function portOfServer(server: HttpsServer): number {
  return (server.address() as AddressInfo).port;
}
