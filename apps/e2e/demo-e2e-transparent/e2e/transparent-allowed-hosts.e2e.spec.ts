/**
 * E2E: a transparent server with no configured token audience whose allowed hosts name two hosts.
 *
 * By default it takes the audience from whichever of them the request names, so a token issued for either host is
 * served, and it says so once at startup. With `future.strictRequestHost` it takes no audience from them: a token for
 * either host is refused until `auth.expectedAudience` names the one this server is.
 */
import * as http from 'node:http';

import { expect, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';

const DESK = 'desk.example.com';
const BILLING = 'billing.example.com';
const NOTE = 'the allowed hosts (security.dnsRebindingProtection.allowedHosts or FRONTMCP_ALLOWED_HOSTS) name';
const SHORT_SECRET = 'under-32-bytes';
const SHORT_SECRET_NOTE = 'JWT_SECRET is under 32 bytes';
const STRICT_NOTE = 'Transparent auth with future.strictRequestHost takes no token audience from the allowed hosts';

/** The status of an MCP initialize sent to `server` with `token`, naming `host` in the Host header. */
function initializeStatus(server: TestServer, token: string, host: string): Promise<number> {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0.0' } },
  });
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port: server.info.port,
        path: '/',
        method: 'POST',
        headers: {
          host,
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'content-length': Buffer.byteLength(body),
        },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
        request.destroy();
      },
    );
    request.on('error', reject);
    request.end(body);
  });
}

describe('transparent auth: allowed hosts that name two hosts', () => {
  let mockOAuth: MockOAuthServer;
  let tokenFactory: TestTokenFactory;
  let lenient: TestServer;
  let strict: TestServer;
  let strictWithAudience: TestServer;

  const startServer = (env: Record<string, string>) =>
    TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-transparent/src/main.allowed-hosts.ts',
      project: 'demo-e2e-transparent',
      env: { IDP_PROVIDER_URL: mockOAuth.info.baseUrl, ALLOWED_HOSTS: `${DESK},${BILLING}`, ...env },
      startupTimeout: 60000,
      debug: process.env['DEBUG'] === '1',
    });

  const tokenFor = (aud: string) => tokenFactory.createTestToken({ sub: 'user-1', aud });

  beforeAll(async () => {
    tokenFactory = new TestTokenFactory({ issuer: 'http://localhost', audience: 'frontmcp-test' });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false });
    const first = await mockOAuth.start();
    await mockOAuth.stop();
    tokenFactory = new TestTokenFactory({ issuer: first.issuer, audience: first.issuer });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false, port: first.port });
    await mockOAuth.start();

    const results = await Promise.allSettled([
      startServer({ JWT_SECRET: SHORT_SECRET }),
      startServer({
        STRICT_REQUEST_HOST: '1',
        JWT_SECRET: SHORT_SECRET,
        VAULT_SECRET: 'a-made-up-vault-secret-of-32-bytes',
      }),
      startServer({ STRICT_REQUEST_HOST: '1', EXPECTED_AUDIENCE: `http://${DESK}` }),
    ]);
    const started = results.map((result) => (result.status === 'fulfilled' ? result.value : undefined));
    [lenient, strict, strictWithAudience] = started as TestServer[];
    const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failure) throw failure.reason;
  }, 120000);

  afterAll(async () => {
    await Promise.all([lenient, strict, strictWithAudience].map((server) => server?.stop()));
    await mockOAuth?.stop();
  });

  it('says once at startup that a token for any of them is accepted, naming the opt-in', () => {
    const notes = lenient.getLogs().filter((line) => line.includes(NOTE));

    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(`${DESK}, ${BILLING}`);
    expect(notes[0]).toContain('future: { strictRequestHost: true }');
    expect(strict.getLogs().filter((line) => line.includes(NOTE))).toEqual([]);
  });

  it('says once at startup that JWT_SECRET is short, and nothing of it with a VAULT_SECRET', () => {
    const notes = lenient.getLogs().filter((line) => line.includes(SHORT_SECRET_NOTE));

    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('signs requestState (elicit/sample) with it. 2.0 does not use it for that');
    expect(lenient.getLogs().join('\n')).not.toContain(SHORT_SECRET);
    expect(strict.getLogs().filter((line) => line.includes(SHORT_SECRET_NOTE))).toEqual([]);
  });

  it('by default, serves a token for either host under that host', async () => {
    expect(await initializeStatus(lenient, await tokenFor(`http://${DESK}`), DESK)).toBe(200);
    expect(await initializeStatus(lenient, await tokenFor(`http://${BILLING}`), BILLING)).toBe(200);
  });

  it('with future.strictRequestHost, refuses a token for either host and says so at startup', async () => {
    expect(strict.getLogs().filter((line) => line.includes(STRICT_NOTE))).toHaveLength(1);
    expect(await initializeStatus(strict, await tokenFor(`http://${DESK}`), DESK)).toBe(401);
    expect(await initializeStatus(strict, await tokenFor(`http://${BILLING}`), BILLING)).toBe(401);
  });

  it('with future.strictRequestHost and auth.expectedAudience, serves only the configured audience', async () => {
    expect(strictWithAudience.getLogs().filter((line) => line.includes(STRICT_NOTE))).toEqual([]);
    expect(await initializeStatus(strictWithAudience, await tokenFor(`http://${DESK}`), DESK)).toBe(200);
    expect(await initializeStatus(strictWithAudience, await tokenFor(`http://${BILLING}`), BILLING)).toBe(401);
  });
});
