/**
 * E2E: remote mode's provider options, through a real sign-in against a `MockOAuthServer`.
 *
 * - `providerConfig.discoveryEnabled` (BC2-024): by default the endpoints come from the provider's metadata, so a
 *   sign-in works with no endpoint set. With `false`, an endpoint not set is the provider URL plus a standard path
 *   (`/authorize`), as in 1.x, with no warning.
 * - `providerConfig.forwardClaims` (not flipped in 2.0): the named provider claims reach FrontMCP's token; the others
 *   stay out, and a claim FrontMCP sets itself (`roles`) is never taken from the provider. Without it, none do, and
 *   no warning names it (a debug line does).
 * - `this.orchestration.getToken()` without an id reads remote mode's one provider.
 * - `auth.tenant` naming a claim `forwardClaims` does not forward: every token would be refused, so the server refuses
 *   to start; with `tenantRequired: false` one startup warning names both options.
 */
import { spawn } from 'node:child_process';

import { decodeJwt } from 'jose';

import { expect, MockOAuthServer, test, TestTokenFactory } from '@frontmcp/testing';

import { browserFetch } from './browser-fetch';

let upstreamServer: MockOAuthServer;

const upstreamUser = {
  sub: 'upstream-user-321',
  email: 'operator@enterprise.example.com',
  name: 'Enterprise Operator',
  claims: { tenant: 'acme', groups: ['support'], roles: ['owner'] },
};

const CLAIMS_NOTE = 'List the ones to add in providerConfig.forwardClaims';
const JWT_SECRET = 'remote-proxy-e2e-shared-secret-0123456789';
const REDIRECT_URI = 'http://127.0.0.1:65010/callback';

beforeAll(async () => {
  upstreamServer = new MockOAuthServer(new TestTokenFactory({ issuer: 'https://upstream.mock.local' }), {
    autoApprove: true,
    testUser: upstreamUser,
    clientId: 'remote-proxy-client',
    validRedirectUris: ['http://localhost:*/oauth/provider/upstream/callback'],
    debug: process.env['DEBUG'] === '1',
  });
  await upstreamServer.start();
  process.env['UPSTREAM_ISSUER'] = upstreamServer.info.issuer;
  process.env['UPSTREAM_CLIENT_ID'] = 'remote-proxy-client';
});

afterAll(async () => {
  delete process.env['UPSTREAM_ISSUER'];
  delete process.env['UPSTREAM_CLIENT_ID'];
  await upstreamServer?.stop();
});

async function authorize(baseUrl: string, codeChallenge: string): Promise<Response> {
  const url = new URL(`${baseUrl}/oauth/authorize`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', 'e2e-client');
  url.searchParams.set('redirect_uri', REDIRECT_URI);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('scope', 'openid profile email');
  url.searchParams.set('state', 'e2e-remote-state');
  return browserFetch(url.toString(), { redirect: 'manual' });
}

/** Approve the client on FrontMCP's approval page, as the user would. */
async function approveClient(pageUrl: string, page: Response): Promise<Response> {
  const html = await page.text();
  const field = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? '';
  const action = /<form method="POST" action="([^"]*)"/.exec(html)?.[1] ?? '';
  return browserFetch(new URL(action, pageUrl).toString(), {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: field('csrf'), consent_session: field('consent_session') }).toString(),
  });
}

/** Sign in through the upstream IdP and return the FrontMCP access token. */
async function signIn(baseUrl: string): Promise<string> {
  const { generateCodeVerifier, sha256Base64url } = await import('@frontmcp/utils');
  const verifier = generateCodeVerifier();
  let current = (await authorize(baseUrl, sha256Base64url(verifier))).headers.get('location');
  let code: string | undefined;
  for (let hop = 0; hop < 10 && current; hop++) {
    let res = await browserFetch(current, { redirect: 'manual' });
    if (res.status === 200) res = await approveClient(current, res);
    const location = res.headers.get('location');
    if (!location) throw new Error(`Expected a redirect at hop ${hop}, got ${res.status}`);
    const next = new URL(location, current);
    if (next.origin === 'http://127.0.0.1:65010') {
      code = next.searchParams.get('code') ?? undefined;
      break;
    }
    current = next.toString();
  }
  expect(code).toBeDefined();
  const tokenRes = await browserFetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: code!,
      redirect_uri: REDIRECT_URI,
      client_id: 'e2e-client',
      code_verifier: verifier,
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  return ((await tokenRes.json()) as { access_token: string }).access_token;
}

interface CallerResult {
  tenant: unknown;
  groups: unknown;
  roles: string[];
  defaultTokenReceived: boolean;
}

test.describe('remote mode with endpoints set and no forwardClaims (defaults)', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remote-proxy/src/main.ts',
    project: 'demo-e2e-remote-proxy',
    env: { JWT_SECRET },
  });

  test('adds no provider claim beyond sub, email and name, and does not warn', async ({ server }) => {
    const first = decodeJwt(await signIn(server.info.baseUrl));
    const second = decodeJwt(await signIn(server.info.baseUrl));

    for (const claims of [first, second]) {
      expect(claims['tenant']).toBeUndefined();
      expect(claims['groups']).toBeUndefined();
      expect(claims['roles']).toBeUndefined();
    }
    expect(server.getLogs().filter((line) => line.includes(CLAIMS_NOTE))).toHaveLength(0);
  });

  test("reads remote mode's provider token with getToken() and no id", async ({ server }) => {
    const client = await server.createClient({ token: await signIn(server.info.baseUrl) });
    try {
      const result = await client.tools.call('caller', {});
      expect(result).toBeSuccessful();
      expect(result.json<CallerResult>()).toMatchObject({ defaultTokenReceived: true, tenant: null, roles: [] });
    } finally {
      await client.disconnect();
    }
  });
});

test.describe('remote mode with forwardClaims', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remote-proxy/src/main.ts',
    project: 'demo-e2e-remote-proxy',
    env: { JWT_SECRET, UPSTREAM_FORWARD_CLAIMS: 'tenant,roles' },
  });

  test('adds the named claims only, and never the provider roles', async ({ server }) => {
    const token = await signIn(server.info.baseUrl);
    const claims = decodeJwt(token);

    expect(claims['tenant']).toBe('acme');
    expect(claims['groups']).toBeUndefined();
    expect(claims['roles']).toBeUndefined();
    expect(server.getLogs().filter((line) => line.includes(CLAIMS_NOTE))).toHaveLength(0);

    const client = await server.createClient({ token });
    try {
      const result = await client.tools.call('caller', {});
      expect(result.json<CallerResult>()).toMatchObject({ tenant: 'acme', groups: null, roles: [] });
    } finally {
      await client.disconnect();
    }
  });
});

test.describe('remote mode with no endpoint set (default)', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remote-proxy/src/main.ts',
    project: 'demo-e2e-remote-proxy',
    env: { JWT_SECRET, UPSTREAM_ENDPOINTS: 'discover' },
  });

  test("signs in through the endpoints of the provider's metadata", async ({ server }) => {
    const { generatePkcePair } = await import('@frontmcp/utils');
    const { codeChallenge } = await generatePkcePair();
    const redirect = await authorize(server.info.baseUrl, codeChallenge);
    const target = new URL(redirect.headers.get('location')!);

    expect(`${target.origin}${target.pathname}`).toBe(`${upstreamServer.info.baseUrl}/oauth/authorize`);
    expect(decodeJwt(await signIn(server.info.baseUrl)).sub).toEqual(expect.any(String));
    expect(server.getLogs().filter((line) => line.includes('discoveryEnabled'))).toHaveLength(0);
  });
});

test.describe('remote mode with no endpoint set and discoveryEnabled: false', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remote-proxy/src/main.ts',
    project: 'demo-e2e-remote-proxy',
    env: { JWT_SECRET, UPSTREAM_ENDPOINTS: 'appended' },
  });

  test('sends the browser to the provider URL plus /authorize, as 1.x did, without a warning', async ({ server }) => {
    const { generatePkcePair } = await import('@frontmcp/utils');
    const { codeChallenge } = await generatePkcePair();
    const redirect = await authorize(server.info.baseUrl, codeChallenge);
    const target = new URL(redirect.headers.get('location')!);

    expect(redirect.status).toBe(302);
    expect(`${target.origin}${target.pathname}`).toBe(`${upstreamServer.info.baseUrl}/authorize`);
    expect(server.getLogs().filter((line) => line.includes('discoveryEnabled'))).toHaveLength(0);
  });
});

const TENANT_NOTE = 'in remote mode the token carries only the provider claims';

/** Start the server by hand and collect what it prints until it exits; undefined when it starts serving instead. */
function startupFailure(env: Record<string, string>): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const child = spawn('npx', ['tsx', 'apps/e2e/demo-e2e-remote-proxy/src/main.ts'], {
      cwd: process.cwd(),
      env: { ...process.env, ...env, PORT: '0', FRONTMCP_DEV_BOOTSTRAP_SENTINEL: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let started = false;
    const collect = (chunk: Buffer) => {
      output += chunk.toString();
      if (!started && output.includes('__FRONTMCP_BOOTSTRAP_COMPLETE__')) {
        started = true;
        child.kill('SIGTERM');
      }
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`the server neither started nor exited:\n${output}`));
    }, 45_000);
    child.on('exit', () => {
      clearTimeout(timer);
      resolve(started ? undefined : output);
    });
  });
}

// Started by hand, so no test.use() server: it never starts
describe('remote mode with auth.tenant and no forwardClaims', () => {
  it('refuses to start, since every token would be refused', async () => {
    const output = await startupFailure({ JWT_SECRET, AUTH_TENANT: 'tenant' });

    expect(output).toContain(TENANT_NOTE);
    expect(output).toContain('so every token would be refused (401)');
  }, 60_000);
});

test.describe('remote mode with auth.tenant, no forwardClaims and tenantRequired: false', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remote-proxy/src/main.ts',
    project: 'demo-e2e-remote-proxy',
    env: { JWT_SECRET, AUTH_TENANT: 'tenant', AUTH_TENANT_OPTIONAL: '1' },
  });

  test('warns once that the tenant claim is not forwarded', async ({ server }) => {
    const lines = server.getLogs().filter((line) => line.includes(TENANT_NOTE));

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('providerConfig.forwardClaims');
  });
});

test.describe('remote mode with auth.tenant forwarded', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remote-proxy/src/main.ts',
    project: 'demo-e2e-remote-proxy',
    env: { JWT_SECRET, AUTH_TENANT: 'tenant', UPSTREAM_FORWARD_CLAIMS: 'tenant' },
  });

  test('does not warn', async ({ server }) => {
    expect(server.getLogs().filter((line) => line.includes(TENANT_NOTE))).toHaveLength(0);
  });
});
