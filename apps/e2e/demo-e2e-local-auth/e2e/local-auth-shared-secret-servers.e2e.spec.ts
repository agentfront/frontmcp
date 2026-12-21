/**
 * E2E: servers that share JWT_SECRET, each listening on every interface (FRONTMCP_BIND_ADDRESS=all).
 *
 * Local mode on a listener that accepts any Host from the network needs a configured address: without one it refuses
 * to start (BC2-170). With FRONTMCP_PUBLIC_URL each server serves its own tokens, replicas (one URL, one name) serve
 * each other's, and a server refuses another server's token, as does a server with allowed hosts, also when the other
 * server issued that token for its address (BC2-211). Servers that set the same `local.issuer` serve only the tokens
 * issued for their own address.
 */
import { spawn } from 'node:child_process';
import * as http from 'node:http';
import { createServer } from 'node:net';

import { expect, TestServer } from '@frontmcp/testing';
import { generateCodeVerifier, sha256Base64url } from '@frontmcp/utils';

import { browserFetch } from './browser-fetch';

const ENTRY = 'npx tsx apps/e2e/demo-e2e-local-auth/src/main.named.ts';
const JWT_SECRET = 'shared-secret-servers-e2e-0123456789abcdef';
const REDIRECT_URI = 'http://127.0.0.1:9878/callback';
const A_HOST = 'a.example.com';
const B_HOST = 'b.example.com';
const C_HOST = 'c.example.com';

function startServer(name: string, env: Record<string, string> = {}, port?: number): Promise<TestServer> {
  return TestServer.start({
    command: ENTRY,
    project: 'demo-e2e-local-auth',
    ...(port !== undefined && { port }),
    startupTimeout: 60000,
    debug: process.env['DEBUG'] === '1',
    env: { SERVER_NAME: name, JWT_SECRET, FRONTMCP_BIND_ADDRESS: 'all', ...env },
  });
}

/** A port no process listens on now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

/** Runs the entry until it exits and returns its exit code and output. */
function runUntilExit(env: Record<string, string>): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(ENTRY, {
      shell: true,
      env: { ...process.env, SERVER_NAME: 'Server U', JWT_SECRET, FRONTMCP_BIND_ADDRESS: 'all', ...env },
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += String(chunk)));
    child.stderr.on('data', (chunk) => (output += String(chunk)));
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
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

/** Signs in on the server's login page as a browser does and returns the access token the code is exchanged for. */
async function signIn(server: TestServer, clientId: string): Promise<string> {
  const baseUrl = server.info.baseUrl;
  const codeVerifier = generateCodeVerifier();
  const authorizeUrl = new URL(`${baseUrl}/oauth/authorize`);
  authorizeUrl.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: sha256Base64url(codeVerifier),
    code_challenge_method: 'S256',
    scope: 'read',
  }).toString();
  const loginPage = await browserFetch(authorizeUrl.toString(), { method: 'GET', redirect: 'manual' });
  expect(loginPage.status).toBe(200);
  const pendingAuthId = (await loginPage.text()).match(/name="pending_auth_id"\s+value="([^"]+)"/)?.[1] ?? '';
  const callbackUrl = new URL(`${baseUrl}/oauth/callback`);
  callbackUrl.search = new URLSearchParams({ pending_auth_id: pendingAuthId }).toString();
  const callback = await browserFetch(callbackUrl.toString(), { method: 'GET', redirect: 'manual' });
  const code = new URL(callback.headers.get('location') ?? baseUrl).searchParams.get('code') ?? '';
  const tokenResponse = await browserFetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: codeVerifier,
    }).toString(),
  });
  expect(tokenResponse.status).toBe(200);
  return ((await tokenResponse.json()) as { access_token: string }).access_token;
}

/** The status of an MCP initialize sent to `server`'s port with `token`, naming `host` in the Host header. */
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

describe('local auth servers sharing JWT_SECRET on a routable bind', () => {
  let serverA: TestServer;
  let replicaA: TestServer;
  let serverB: TestServer;
  let serverC: TestServer;
  let siblingOfC: TestServer;

  beforeAll(async () => {
    const portC = await freePort();
    [serverA, replicaA, serverB, serverC, siblingOfC] = await startAll([
      startServer('Server A', { FRONTMCP_PUBLIC_URL: `http://${A_HOST}` }),
      startServer('Server A', { FRONTMCP_PUBLIC_URL: `http://${A_HOST}` }),
      startServer('Server B', { FRONTMCP_PUBLIC_URL: `http://${B_HOST}` }),
      startServer('Server C', { FRONTMCP_ALLOWED_HOSTS: `${C_HOST},localhost:${portC}` }, portC),
      // Another server that issues its tokens for server C's address, as one whose address follows the Host does
      startServer('Server S', { FRONTMCP_PUBLIC_URL: `http://${C_HOST}` }),
    ]);
  }, 120000);

  afterAll(async () => {
    await Promise.all([serverA, replicaA, serverB, serverC, siblingOfC].map((server) => server?.stop()));
  });

  it('refuses to start with no configured address, naming FRONTMCP_PUBLIC_URL', async () => {
    const { code, output } = await runUntilExit({ PORT: String(await freePort()) });

    expect(code).not.toBe(0);
    expect(output).toContain('SERVER_ADDRESS_REQUIRED');
    expect(output).toContain('FRONTMCP_PUBLIC_URL');
  }, 90000);

  it('each server serves the token it issued', async () => {
    const tokenA = await signIn(serverA, 'e2e-shared-a');

    expect(await initializeStatus(serverA, tokenA, A_HOST)).toBe(200);
    expect(await initializeStatus(serverA, tokenA, `localhost:${serverA.info.port}`)).toBe(200);
    expect(await initializeStatus(serverB, await signIn(serverB, 'e2e-shared-b'), B_HOST)).toBe(200);
    const hostC = `localhost:${serverC.info.port}`;
    expect(await initializeStatus(serverC, await signIn(serverC, 'e2e-shared-c'), hostC)).toBe(200);
  });

  it("server A refuses server B's token", async () => {
    const tokenB = await signIn(serverB, 'e2e-shared-b');

    for (const host of [B_HOST, A_HOST, `localhost:${serverA.info.port}`, C_HOST]) {
      expect(await initializeStatus(serverA, tokenB, host)).toBe(401);
    }
  });

  it('a replica of server A (same URL, same name, same JWT_SECRET) serves its tokens', async () => {
    const tokenA = await signIn(serverA, 'e2e-shared-replica');

    expect(await initializeStatus(replicaA, tokenA, A_HOST)).toBe(200);
  });

  it("a server with allowed hosts refuses another server's token", async () => {
    const tokenB = await signIn(serverB, 'e2e-shared-b');

    expect(await initializeStatus(serverC, tokenB, B_HOST)).toBe(403);
    expect(await initializeStatus(serverC, tokenB, C_HOST)).toBe(401);
    expect(await initializeStatus(serverC, tokenB, `localhost:${serverC.info.port}`)).toBe(401);
  });

  it('a server with allowed hosts refuses a token another server issued for its address (BC2-211)', async () => {
    const tokenS = await signIn(siblingOfC, 'e2e-shared-s');
    const claims = JSON.parse(Buffer.from(tokenS.split('.')[1], 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;

    // The token names server C's address as its issuer; only the server that issued it differs
    expect(claims['iss']).toBe(`http://${C_HOST}`);
    expect(claims['frontmcp_server']).toBe('Server S');
    expect(await initializeStatus(siblingOfC, tokenS, C_HOST)).toBe(200);
    expect(await initializeStatus(serverC, tokenS, C_HOST)).toBe(401);
    expect(await initializeStatus(serverC, tokenS, `localhost:${serverC.info.port}`)).toBe(401);
  });
});

describe('local auth servers that set the same local.issuer', () => {
  let first: TestServer;
  let second: TestServer;

  beforeAll(async () => {
    const port = await freePort();
    const env = { LOCAL_ISSUER: `http://localhost:${port}` };
    [first, second] = await startAll([startServer('Server P', env, port), startServer('Server P', env)]);
  }, 120000);

  afterAll(async () => {
    await Promise.all([first, second].map((server) => server?.stop()));
  });

  it('each serves only the tokens issued for its own address', async () => {
    const token = await signIn(first, 'e2e-shared-issuer');

    expect(await initializeStatus(first, token, `localhost:${first.info.port}`)).toBe(200);
    expect(await initializeStatus(second, token, `localhost:${second.info.port}`)).toBe(401);
  });
});
