/**
 * E2E: what the request Host decides on local auth servers listening on every interface (FRONTMCP_BIND_ADDRESS=all).
 *
 * - A server that names no address takes a client assertion (private_key_jwt) for the token endpoint of the Host the
 *   request names, and says so at startup. With `future.strictRequestHost` it refuses one, apart from one for a
 *   loopback address. With `auth.expectedAudience` alone it does the same by default, and with the opt-in it takes only
 *   an assertion for the address `expectedAudience` lists.
 * - A server with FRONTMCP_PUBLIC_URL and no `auth.local.issuer` accepts a token another server with the same
 *   JWT_SECRET issued for its address, and says so at startup. With `future.strictRequestHost` it refuses one.
 * - Behind a trusted proxy, an X-Forwarded-Proto that is not http or https is ignored.
 */
import * as http from 'node:http';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';

import { expect, TestServer } from '@frontmcp/testing';

const ENTRY = 'npx tsx apps/e2e/demo-e2e-local-auth/src/main.request-host.ts';
const JWT_SECRET = 'request-host-checks-e2e-0123456789abcdef';
const MACHINE_AGENT_SECRET = 'machine-agent-e2e-value-0123456789';
const OTHER_HOST = 'billing.example.com';
const PINNED_HOST = 'desk.example.com';
const ASSERTION_NOTE = 'Auth takes client assertions (private_key_jwt) for the address each request names';
const ISSUING_SERVER_NOTE = 'so it does not check which server issued a token';
const REFUSED_NOTE = 'client assertion refused';

let signingKey: CryptoKey;
let signingJwk: string;

function startServer(name: string, env: Record<string, string> = {}): Promise<TestServer> {
  return TestServer.start({
    command: ENTRY,
    project: 'demo-e2e-local-auth',
    startupTimeout: 60000,
    debug: process.env['DEBUG'] === '1',
    env: {
      SERVER_NAME: name,
      JWT_SECRET,
      MACHINE_AGENT_SECRET,
      SIGNING_AGENT_JWK: signingJwk,
      FRONTMCP_BIND_ADDRESS: 'all',
      ...env,
    },
  });
}

/** Starts every server; when one fails, waits for the others, stops those that started, and rethrows. */
async function startAll(starts: Array<Promise<TestServer>>): Promise<TestServer[]> {
  const results = await Promise.allSettled(starts);
  const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  const started = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
  if (!failure) return started;
  await Promise.allSettled(started.map((server) => server.stop()));
  throw failure.reason;
}

interface RawAnswer {
  status: number;
  body: string;
}

/** A request to `server`'s port with exactly these headers, `host` included. */
function rawRequest(
  server: TestServer,
  options: { method?: string; path: string; headers: Record<string, string>; body?: string },
): Promise<RawAnswer> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port: server.info.port,
        path: options.path,
        method: options.method ?? 'GET',
        headers: {
          ...options.headers,
          ...(options.body !== undefined && { 'content-length': Buffer.byteLength(options.body) }),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
        response.on('error', reject);
      },
    );
    request.on('error', reject);
    request.end(options.body);
  });
}

/** A client_credentials token request to `server` under `host`. */
async function tokenRequest(server: TestServer, host: string, form: Record<string, string>): Promise<RawAnswer> {
  return rawRequest(server, {
    method: 'POST',
    path: '/oauth/token',
    headers: { host, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', ...form }).toString(),
  });
}

/** An assertion `signing-agent` signed for the token endpoint `audience`. */
function assertionFor(audience: string): Promise<string> {
  return new SignJWT({ jti: `jti-${Math.random()}` })
    .setProtectedHeader({ alg: 'ES256', kid: 'signing-agent-1' })
    .setIssuer('signing-agent')
    .setSubject('signing-agent')
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime('2m')
    .sign(signingKey);
}

async function assertionTokenRequest(server: TestServer, host: string, audience: string): Promise<RawAnswer> {
  return tokenRequest(server, host, {
    client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    client_assertion: await assertionFor(audience),
  });
}

/** A token `machine-agent` gets from `server` under `host`. */
async function machineToken(server: TestServer, host: string): Promise<string> {
  const answer = await tokenRequest(server, host, { client_id: 'machine-agent', client_secret: MACHINE_AGENT_SECRET });
  expect(answer.status).toBe(200);
  return (JSON.parse(answer.body) as { access_token: string }).access_token;
}

/** The status of an MCP initialize sent to `server` with `token`, naming `host` in the Host header. */
async function initializeStatus(server: TestServer, token: string, host: string): Promise<number> {
  const answer = await rawRequest(server, {
    method: 'POST',
    path: '/',
    headers: {
      host,
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0.0' } },
    }),
  });
  return answer.status;
}

function notes(server: TestServer, note: string): string[] {
  return server.getLogs().filter((line) => line.includes(note));
}

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  signingKey = pair.privateKey;
  signingJwk = JSON.stringify({
    ...(await exportJWK(pair.publicKey)),
    kid: 'signing-agent-1',
    alg: 'ES256',
    use: 'sig',
  });
});

describe('local auth: what the request Host decides', () => {
  let open: TestServer;
  let openStrict: TestServer;
  let unpinned: TestServer;
  let pinned: TestServer;
  let pinnedStrict: TestServer;
  let audience: TestServer;
  let audienceStrict: TestServer;

  beforeAll(async () => {
    [open, openStrict, unpinned, pinned, pinnedStrict, audience, audienceStrict] = await startAll([
      startServer('Desk open', { FRONTMCP_TRUST_PROXY: 'true' }),
      startServer('Desk open strict', { STRICT_REQUEST_HOST: '1' }),
      startServer('Billing'),
      startServer('Desk pinned', { FRONTMCP_PUBLIC_URL: `http://${PINNED_HOST}` }),
      startServer('Desk pinned strict', { FRONTMCP_PUBLIC_URL: `http://${PINNED_HOST}`, STRICT_REQUEST_HOST: '1' }),
      startServer('Desk audience', { EXPECTED_AUDIENCE: `http://${PINNED_HOST}` }),
      startServer('Desk audience strict', { EXPECTED_AUDIENCE: `http://${PINNED_HOST}`, STRICT_REQUEST_HOST: '1' }),
    ]);
  }, 120000);

  afterAll(async () => {
    await Promise.all(
      [open, openStrict, unpinned, pinned, pinnedStrict, audience, audienceStrict].map((server) => server?.stop()),
    );
  });

  describe('client assertions on a server that names no address', () => {
    it('says once at startup that it takes them for the address the request names, and not with the opt-in', () => {
      const found = notes(open, ASSERTION_NOTE);

      expect(found).toHaveLength(1);
      expect(found[0]).toContain('future: { strictRequestHost: true }');
      expect(notes(openStrict, ASSERTION_NOTE)).toEqual([]);
      expect(notes(pinned, ASSERTION_NOTE)).toEqual([]);
    });

    it('by default, takes an assertion for the token endpoint of the Host the request names', async () => {
      const answer = await assertionTokenRequest(open, OTHER_HOST, `http://${OTHER_HOST}/oauth/token`);

      expect(answer.status).toBe(200);
    });

    it('with future.strictRequestHost, refuses that assertion', async () => {
      const answer = await assertionTokenRequest(openStrict, OTHER_HOST, `http://${OTHER_HOST}/oauth/token`);

      expect(answer.status).toBe(401);
      expect(JSON.parse(answer.body)).toMatchObject({ error: 'invalid_client' });
    });

    it('with future.strictRequestHost, takes an assertion for its loopback address', async () => {
      const host = `localhost:${openStrict.info.port}`;
      const answer = await assertionTokenRequest(openStrict, host, `http://${host}/oauth/token`);

      expect(answer.status).toBe(200);
    });

    it('with future.strictRequestHost, notes no refused assertion for a request that carries none', async () => {
      const before = notes(openStrict, REFUSED_NOTE).length;

      await machineToken(openStrict, OTHER_HOST);

      expect(notes(openStrict, REFUSED_NOTE)).toHaveLength(before);
    });
  });

  describe('client assertions on a server with auth.expectedAudience alone', () => {
    it('says at startup that it takes them for the address the request names, and not with the opt-in', () => {
      expect(notes(audience, ASSERTION_NOTE)).toHaveLength(1);
      expect(notes(audienceStrict, ASSERTION_NOTE)).toEqual([]);
    });

    it('by default, takes an assertion for the token endpoint of the Host the request names', async () => {
      const answer = await assertionTokenRequest(audience, OTHER_HOST, `http://${OTHER_HOST}/oauth/token`);

      expect(answer.status).toBe(200);
    });

    it('with future.strictRequestHost, refuses that assertion', async () => {
      const answer = await assertionTokenRequest(audienceStrict, OTHER_HOST, `http://${OTHER_HOST}/oauth/token`);

      expect(answer.status).toBe(401);
      expect(JSON.parse(answer.body)).toMatchObject({ error: 'invalid_client' });
    });

    it('with future.strictRequestHost, takes an assertion for the address auth.expectedAudience lists', async () => {
      const answer = await assertionTokenRequest(audienceStrict, OTHER_HOST, `http://${PINNED_HOST}/oauth/token`);

      expect(answer.status).toBe(200);
    });
  });

  describe('the issuing server on a server with FRONTMCP_PUBLIC_URL', () => {
    it('says once at startup that it does not check which server issued a token, and not with the opt-in', () => {
      const found = notes(pinned, ISSUING_SERVER_NOTE);

      expect(found).toHaveLength(1);
      expect(found[0]).toContain('future: { strictRequestHost: true }');
      expect(notes(pinnedStrict, ISSUING_SERVER_NOTE)).toEqual([]);
      expect(notes(open, ISSUING_SERVER_NOTE)).toEqual([]);
    });

    it('by default, serves a token another server with the same JWT_SECRET issued under its Host', async () => {
      const token = await machineToken(unpinned, PINNED_HOST);

      expect(await initializeStatus(pinned, token, PINNED_HOST)).toBe(200);
    });

    it('with future.strictRequestHost, refuses that token and serves its own', async () => {
      const token = await machineToken(unpinned, PINNED_HOST);
      const own = await machineToken(pinnedStrict, PINNED_HOST);

      expect(await initializeStatus(pinnedStrict, token, PINNED_HOST)).toBe(401);
      expect(await initializeStatus(pinnedStrict, own, PINNED_HOST)).toBe(200);
    });
  });

  describe('a forwarded scheme behind a trusted proxy', () => {
    async function metadataWith(proto: string): Promise<Record<string, unknown>> {
      const answer = await rawRequest(open, {
        path: '/.well-known/oauth-authorization-server',
        headers: { host: `localhost:${open.info.port}`, 'x-forwarded-proto': proto },
      });
      expect(answer.status).toBe(200);
      return JSON.parse(answer.body) as Record<string, unknown>;
    }

    it('takes https and http', async () => {
      expect(String((await metadataWith('https'))['issuer'])).toMatch(/^https:\/\/localhost:\d+/);
      expect(String((await metadataWith('http'))['issuer'])).toMatch(/^http:\/\/localhost:\d+/);
    });

    it('ignores a value that is not http or https, so the advertised host stays the request’s', async () => {
      const metadata = await metadataWith('https://other.example/#');

      for (const field of ['issuer', 'token_endpoint', 'authorization_endpoint']) {
        expect(new URL(String(metadata[field])).host).toBe(`localhost:${open.info.port}`);
      }
    });
  });
});
