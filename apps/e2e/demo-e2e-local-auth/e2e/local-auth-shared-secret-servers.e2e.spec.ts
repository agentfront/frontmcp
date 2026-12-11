/**
 * E2E: servers that share JWT_SECRET, each listening on every interface (FRONTMCP_BIND_ADDRESS=all).
 *
 * The tokens a server issues name it (`info.name`). Each server serves its own tokens, replicas (same name) serve each
 * other's, and a server refuses the tokens of a server with another name. A server with FRONTMCP_PUBLIC_URL keeps its
 * configured address. The servers with no configured address say so at startup.
 */
import * as http from 'node:http';

import { expect, TestServer } from '@frontmcp/testing';
import { generateCodeVerifier, sha256Base64url } from '@frontmcp/utils';

import { browserFetch } from './browser-fetch';

const ENTRY = 'npx tsx apps/e2e/demo-e2e-local-auth/src/main.named.ts';
const JWT_SECRET = 'shared-secret-servers-e2e-0123456789abcdef';
const REDIRECT_URI = 'http://127.0.0.1:9878/callback';
const PINNED_HOST = 'pinned.example.com';
const STARTUP_NOTE = 'no server address is configured';

function startServer(name: string, env: Record<string, string> = {}): Promise<TestServer> {
  return TestServer.start({
    command: ENTRY,
    project: 'demo-e2e-local-auth',
    startupTimeout: 60000,
    debug: process.env['DEBUG'] === '1',
    env: { SERVER_NAME: name, JWT_SECRET, FRONTMCP_BIND_ADDRESS: 'all', ...env },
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
  let pinned: TestServer;
  let hostA: string;
  let hostB: string;

  beforeAll(async () => {
    [serverA, replicaA, serverB, pinned] = await startAll([
      startServer('Server A'),
      startServer('Server A'),
      startServer('Server B'),
      startServer('Server P', { FRONTMCP_PUBLIC_URL: `http://${PINNED_HOST}` }),
    ]);
    hostA = `localhost:${serverA.info.port}`;
    hostB = `localhost:${serverB.info.port}`;
  }, 120000);

  afterAll(async () => {
    await Promise.all([serverA, replicaA, serverB, pinned].map((server) => server?.stop()));
  });

  it('says at startup what to set when no server address is configured, and nothing when one is', () => {
    const notes = serverA.getLogs().filter((line) => line.includes(STARTUP_NOTE));

    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('FRONTMCP_PUBLIC_URL');
    expect(pinned.getLogs().filter((line) => line.includes(STARTUP_NOTE))).toEqual([]);
  });

  it('each server serves the token it issued', async () => {
    expect(await initializeStatus(serverA, await signIn(serverA, 'e2e-shared-a'), hostA)).toBe(200);
    expect(await initializeStatus(serverB, await signIn(serverB, 'e2e-shared-b'), hostB)).toBe(200);
  });

  it("server A refuses server B's token", async () => {
    const tokenB = await signIn(serverB, 'e2e-shared-b');

    for (const host of [hostB, hostA, `localhost:${replicaA.info.port}`, PINNED_HOST]) {
      expect(await initializeStatus(serverA, tokenB, host)).toBe(401);
    }
  });

  it('a replica of server A (same name, same JWT_SECRET) serves its tokens', async () => {
    const tokenA = await signIn(serverA, 'e2e-shared-replica');

    expect(await initializeStatus(replicaA, tokenA, hostA)).toBe(200);
  });

  it('a server with FRONTMCP_PUBLIC_URL serves its own tokens and refuses the others', async () => {
    const tokenP = await signIn(pinned, 'e2e-shared-pinned');
    const tokenB = await signIn(serverB, 'e2e-shared-b');

    expect(await initializeStatus(pinned, tokenP, PINNED_HOST)).toBe(200);
    expect(await initializeStatus(pinned, tokenP, `localhost:${pinned.info.port}`)).toBe(200);
    expect(await initializeStatus(pinned, tokenB, hostB)).toBe(401);
    expect(await initializeStatus(serverA, tokenP, PINNED_HOST)).toBe(401);
  });
});
