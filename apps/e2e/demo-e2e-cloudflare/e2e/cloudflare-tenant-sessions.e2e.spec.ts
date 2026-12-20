/**
 * E2E: a Durable Object session belongs to the tenant that opened it (`auth.tenant`).
 *
 * Builds the fixture with the real CLI, boots the Worker in workerd via `wrangler dev`, and
 * serves the identity provider's keys from this process. The same user (same issuer and
 * subject) signs in under two tenants: the session the first tenant opened answers the
 * second as an unknown session (404) on POST, GET and DELETE, and keeps serving its owner.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

const ROOT_DIR = path.resolve(__dirname, '../../../..');
const FIXTURE_DIR = path.resolve(__dirname, '..', 'fixture-tenant-sessions');
const WRANGLER_TOML = path.join(FIXTURE_DIR, 'wrangler.toml');
const FRONTMCP_BIN = path.join(ROOT_DIR, 'libs', 'cli', 'dist', 'src', 'core', 'cli.js');
const WRANGLER_BIN = path.join(ROOT_DIR, 'node_modules', '.bin', 'wrangler');
const PORT = 8796;
const PROVIDER_PORT = 8797;
const PROVIDER = `http://127.0.0.1:${PROVIDER_PORT}`;
const MCP_URL = `http://127.0.0.1:${PORT}/mcp`;
const PROTOCOL = '2025-06-18';

type JsonRpcResponse = { result?: { content?: Array<{ text?: string }> }; error?: { code: number; message: string } };

let worker: ChildProcess | undefined;
let workerLog = '';
let committedWranglerToml = '';
let provider: http.Server | undefined;
let sign: (tenant: string) => Promise<string>;

async function startProvider(): Promise<void> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'e2e-key', alg: 'RS256', use: 'sig' };
  sign = (tenant) =>
    new SignJWT({ org_id: tenant })
      .setProtectedHeader({ alg: 'RS256', kid: 'e2e-key' })
      .setIssuer(PROVIDER)
      .setSubject('nour')
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey);
  const documents: Record<string, unknown> = {
    '/jwks': { keys: [jwk] },
    '/.well-known/openid-configuration': { issuer: PROVIDER, jwks_uri: `${PROVIDER}/jwks` },
    '/.well-known/oauth-authorization-server': { issuer: PROVIDER, jwks_uri: `${PROVIDER}/jwks` },
  };
  provider = http.createServer((req, res) => {
    const document = documents[(req.url ?? '').split('?')[0]];
    res.writeHead(document ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(document ?? {}));
  });
  await new Promise<void>((resolve) => provider?.listen(PROVIDER_PORT, '127.0.0.1', resolve));
}

async function waitForReady(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (worker && worker.exitCode !== null) return false;
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/healthz`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return true;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

async function readMcp(response: Response): Promise<JsonRpcResponse> {
  const text = await response.text();
  if ((response.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const dataLine = text.split('\n').find((line) => line.startsWith('data:'));
    return dataLine ? (JSON.parse(dataLine.slice('data:'.length).trim()) as JsonRpcResponse) : {};
  }
  return text ? (JSON.parse(text) as JsonRpcResponse) : {};
}

function request(
  method: 'GET' | 'POST' | 'DELETE',
  token: string,
  sessionId?: string,
  body?: unknown,
): Promise<Response> {
  return fetch(MCP_URL, {
    method,
    headers: {
      accept: method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream',
      'mcp-protocol-version': PROTOCOL,
      authorization: `Bearer ${token}`,
      ...(body !== undefined && { 'content-type': 'application/json' }),
      ...(sessionId && { 'mcp-session-id': sessionId }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15000),
  });
}

async function openSession(token: string): Promise<string> {
  const response = await request('POST', token, undefined, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'cf-tenant-e2e', version: '1.0.0' } },
  });
  const sessionId = response.headers.get('mcp-session-id');
  await response.body?.cancel();
  if (!sessionId) throw new Error(`initialize returned no Mcp-Session-Id (status ${response.status})`);
  await (
    await request('POST', token, sessionId, { jsonrpc: '2.0', method: 'notifications/initialized' })
  ).body?.cancel();
  return sessionId;
}

const whoami = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'whoami', arguments: {} } };

async function expectUnknownSession(response: Response): Promise<void> {
  expect(response.status).toBe(404);
  expect(((await response.json()) as JsonRpcResponse).error?.message).toBe('Session not found');
}

describe('Durable Object sessions with auth.tenant (workerd)', () => {
  beforeAll(async () => {
    if (!fs.existsSync(FRONTMCP_BIN)) {
      throw new Error(`frontmcp CLI not built at ${FRONTMCP_BIN}. Run \`yarn nx build cli\` first.`);
    }
    if (!fs.existsSync(WRANGLER_BIN)) {
      throw new Error(`wrangler not installed at ${WRANGLER_BIN}.`);
    }
    await startProvider();

    committedWranglerToml = fs.readFileSync(WRANGLER_TOML, 'utf8');
    fs.rmSync(path.join(FIXTURE_DIR, 'dist'), { recursive: true, force: true });
    fs.rmSync(path.join(FIXTURE_DIR, '.wrangler'), { recursive: true, force: true });
    execFileSync('node', [FRONTMCP_BIN, 'build', '--target', 'cloudflare'], {
      cwd: FIXTURE_DIR,
      env: { ...process.env, FRONTMCP_LOG_LEVEL: 'error' },
      stdio: 'pipe',
    });

    worker = spawn(WRANGLER_BIN, ['dev', '--port', String(PORT), '--ip', '127.0.0.1'], {
      cwd: FIXTURE_DIR,
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
      detached: true,
      stdio: 'pipe',
    });
    worker.stdout?.on('data', (chunk) => (workerLog += chunk.toString()));
    worker.stderr?.on('data', (chunk) => (workerLog += chunk.toString()));

    if (!(await waitForReady(150000))) {
      throw new Error(`worker did not become ready. wrangler output:\n${workerLog.slice(-4000)}`);
    }
  }, 170000);

  afterAll(async () => {
    if (committedWranglerToml) fs.writeFileSync(WRANGLER_TOML, committedWranglerToml);
    await new Promise((resolve) => (provider ? provider.close(resolve) : resolve(undefined)));
    if (!worker?.pid) return;
    try {
      process.kill(-worker.pid, 'SIGTERM');
    } catch {
      worker.kill('SIGTERM');
    }
  });

  it('serves the session to the tenant that opened it, also after a token refresh', async () => {
    const sessionId = await openSession(await sign('acme'));

    const response = await request('POST', await sign('acme'), sessionId, whoami);

    expect(response.status).toBe(200);
    expect((await readMcp(response)).result?.content?.[0]?.text).toBe('acme');
  });

  it('answers the same user from another tenant as an unknown session, on POST, GET and DELETE', async () => {
    const owner = await sign('acme');
    const sessionId = await openSession(owner);
    const other = await sign('globex');

    await expectUnknownSession(await request('POST', other, sessionId, whoami));
    await expectUnknownSession(await request('GET', other, sessionId));
    await expectUnknownSession(await request('DELETE', other, sessionId));

    const after = await request('POST', owner, sessionId, whoami);
    expect(after.status).toBe(200);
    expect((await readMcp(after)).result?.content?.[0]?.text).toBe('acme');
  });

  it('gives the other tenant a session of its own', async () => {
    const sessionId = await openSession(await sign('globex'));

    const response = await request('POST', await sign('globex'), sessionId, whoami);

    expect((await readMcp(response)).result?.content?.[0]?.text).toBe('globex');
  });
});
