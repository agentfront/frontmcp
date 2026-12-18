/**
 * E2E: a transparent server whose allowed hosts name several hosts (BC2-212).
 *
 * Without `auth.expectedAudience` or FRONTMCP_PUBLIC_URL, the audience a token must name is the address of the listed
 * host the request names, so several listed hosts would be several audiences: such a server refuses to start. Hosts count
 * by name, ports and loopback names left out: loopback names beside one host (local development) start, and so does a server with `expectedAudience`, which then checks every
 * token against that audience whichever listed host the request names.
 */
import { spawn } from 'node:child_process';
import * as http from 'node:http';
import { createServer } from 'node:net';

import { expect, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';

const ENTRY = 'npx tsx apps/e2e/demo-e2e-transparent/src/main.ts';
const DESK = 'desk.example.com';
const BILLING = 'billing.example.com';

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
    const child = spawn(ENTRY, { shell: true, env: { ...process.env, ...env } });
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

describe('transparent auth with several allowed hosts', () => {
  let mockOAuth: MockOAuthServer;
  let tokenFactory: TestTokenFactory;
  let providerUrl: string;
  const servers: TestServer[] = [];

  beforeAll(async () => {
    const probeFactory = new TestTokenFactory({ issuer: 'http://localhost', audience: 'frontmcp-test' });
    const probe = new MockOAuthServer(probeFactory, { debug: false });
    const probeInfo = await probe.start();
    await probe.stop();

    tokenFactory = new TestTokenFactory({ issuer: probeInfo.issuer, audience: probeInfo.issuer });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false, port: probeInfo.port });
    providerUrl = (await mockOAuth.start()).baseUrl;
  }, 60000);

  afterAll(async () => {
    await Promise.allSettled(servers.map((server) => server.stop()));
    await mockOAuth?.stop();
  });

  async function startServer(port: number, env: Record<string, string>): Promise<TestServer> {
    const server = await TestServer.start({
      command: ENTRY,
      project: 'demo-e2e-transparent',
      port,
      env: { IDP_PROVIDER_URL: providerUrl, ...env },
      startupTimeout: 30000,
      debug: false,
    });
    servers.push(server);
    return server;
  }

  it('refuses to start without expectedAudience, naming the hosts and what to set', async () => {
    const { code, output } = await runUntilExit({
      PORT: String(await freePort()),
      IDP_PROVIDER_URL: providerUrl,
      IDP_EXPECTED_AUDIENCE: 'none',
      FRONTMCP_ALLOWED_HOSTS: `${DESK},${BILLING}`,
    });

    expect(code).not.toBe(0);
    expect(output).toContain('TRANSPARENT_AUDIENCE_REQUIRED');
    expect(output).toContain(`(${DESK}, ${BILLING})`);
    expect(output).toContain('auth.expectedAudience');
    expect(output).toContain('FRONTMCP_PUBLIC_URL');
  }, 90000);

  it('starts with loopback names beside one host, and serves a token for its loopback address', async () => {
    const port = await freePort();
    const server = await startServer(port, {
      IDP_EXPECTED_AUDIENCE: 'none',
      FRONTMCP_ALLOWED_HOSTS: `localhost:${port},127.0.0.1:${port},${DESK}`,
    });
    const token = await tokenFactory.createTestToken({ sub: 'dev-user', aud: `http://localhost:${port}` });

    expect(await initializeStatus(server, token, `localhost:${port}`)).toBe(200);
  }, 60000);

  it('with expectedAudience, checks every listed host against it', async () => {
    const port = await freePort();
    const server = await startServer(port, {
      IDP_EXPECTED_AUDIENCE: `http://${DESK}`,
      FRONTMCP_ALLOWED_HOSTS: `${DESK},${BILLING},localhost:${port}`,
    });
    const deskToken = await tokenFactory.createTestToken({ sub: 'desk-user', aud: `http://${DESK}` });
    const billingToken = await tokenFactory.createTestToken({ sub: 'billing-user', aud: `http://${BILLING}` });

    expect(await initializeStatus(server, deskToken, DESK)).toBe(200);
    expect(await initializeStatus(server, deskToken, BILLING)).toBe(200);
    expect(await initializeStatus(server, billingToken, BILLING)).toBe(401);
    expect(await initializeStatus(server, billingToken, DESK)).toBe(401);
  }, 60000);
});
