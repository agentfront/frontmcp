/**
 * E2E: Workload Authorization Grants on `frontmcp build --target cloudflare` with `deployments[].authStore`.
 *
 * A `local`-auth Worker trusts one workload identity platform (a `profile: 'wag'` entry with inline keys, made by the
 * test). An agent redeems a grant for a token naming the workload and calls a tool with it. The auth store Durable
 * Object, kept in wrangler's local state, records the grant's `jti`, so the same grant presented to a fresh isolate is
 * refused.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';

import { bytesToHex, randomBytes, randomUUID } from '@frontmcp/utils';

const ROOT_DIR = path.resolve(__dirname, '../../../..');
const FIXTURE_DIR = path.resolve(__dirname, '..', 'fixture-wag');
const WRANGLER_TOML = path.join(FIXTURE_DIR, 'wrangler.toml');
const FRONTMCP_BIN = path.join(ROOT_DIR, 'libs', 'cli', 'dist', 'src', 'core', 'cli.js');
const WRANGLER_BIN = path.join(ROOT_DIR, 'node_modules', '.bin', 'wrangler');
const PORT = 8797;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const PLATFORM_ISSUER = 'https://platform.example.test';
const JWT_BEARER_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const WAG_GRANT_PROFILE = 'urn:ietf:params:oauth:grant-profile:wag';
const KEY_ID = 'platform-1';
// The authorization server of a server at /mcp publishes its metadata under that path (RFC 8414 §3)
const AS_METADATA_URL = `${BASE_URL}/.well-known/oauth-authorization-server/mcp`;
const JWT_SECRET = bytesToHex(randomBytes(32));

let worker: ChildProcess | undefined;
let workerLog = '';
let committedWranglerToml = '';
let isolatesStarted = 0;
let platformKey: CryptoKey;
let platformJwks = '';
let audience = '';
let resource = '';
let tokenEndpoint = '';

async function waitForReady(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (worker && worker.exitCode !== null) return false;
    try {
      const response = await fetch(`${BASE_URL}/healthz`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return true;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

async function startIsolate(): Promise<void> {
  worker = spawn(
    WRANGLER_BIN,
    [
      'dev',
      '--port',
      String(PORT),
      '--ip',
      '127.0.0.1',
      '--var',
      `JWT_SECRET:${JWT_SECRET}`,
      '--var',
      `WAG_PLATFORM_JWKS:${platformJwks}`,
    ],
    {
      cwd: FIXTURE_DIR,
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
      detached: true,
      stdio: 'pipe',
    },
  );
  worker.stdout?.on('data', (chunk) => (workerLog += chunk.toString()));
  worker.stderr?.on('data', (chunk) => (workerLog += chunk.toString()));
  if (!(await waitForReady(150000))) {
    throw new Error(`worker did not become ready. wrangler output:\n${workerLog.slice(-4000)}`);
  }
  isolatesStarted++;
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    process.kill(-(child.pid as number), signal);
  } catch {
    child.kill(signal);
  }
}

async function exitsWithin(exited: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms)));
  const result = await Promise.race([exited.then(() => true), timedOut]);
  clearTimeout(timer);
  return result;
}

/** Resolves once nothing answers on the port, so the next isolate can't be confused with the old one. */
async function waitForPortClosed(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fetch(`${BASE_URL}/healthz`, { signal: AbortSignal.timeout(1000) });
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`port ${PORT} still answers after wrangler dev exited`);
}

async function stopIsolate(): Promise<void> {
  const running = worker;
  worker = undefined;
  if (!running?.pid) return;
  const exited =
    running.exitCode !== null || running.signalCode !== null
      ? Promise.resolve()
      : new Promise((resolve) => running.once('exit', resolve));
  signalGroup(running, 'SIGTERM');
  if (!(await exitsWithin(exited, 10000))) {
    signalGroup(running, 'SIGKILL');
    if (!(await exitsWithin(exited, 5000))) throw new Error('wrangler dev did not exit after SIGKILL');
  }
  // workerd runs in the same process group and may outlive wrangler.
  signalGroup(running, 'SIGKILL');
  running.stdout?.destroy();
  running.stderr?.destroy();
  await waitForPortClosed(10000);
}

async function restartIsolate(): Promise<void> {
  await stopIsolate();
  await startIsolate();
}

async function getJson(url: string): Promise<Record<string, unknown>> {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

/** A grant from the workload identity platform for agent-7, valid for two minutes. */
function workloadGrant(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: PLATFORM_ISSUER,
    sub: 'agent-7',
    aud: audience,
    jti: randomUUID(),
    iat: now,
    exp: now + 120,
  })
    .setProtectedHeader({ alg: 'ES256', kid: KEY_ID, typ: 'oauth-wag+jwt' })
    .sign(platformKey);
}

async function redeem(assertion: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(tokenEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: JWT_BEARER_GRANT_TYPE, assertion, resource }).toString(),
    signal: AbortSignal.timeout(15000),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const claimsOf = (token: unknown) =>
  JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString()) as Record<string, unknown>;

/** A stateless 2026-07-28 tools/call at /mcp with the access token, read from JSON or the SSE stream. */
async function callTool(accessToken: string, name: string): Promise<{ status: number; text: string | undefined }> {
  const response = await fetch(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${accessToken}`,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': name,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name,
        arguments: {},
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
    signal: AbortSignal.timeout(15000),
  });
  const raw = await response.text();
  const payload = (response.headers.get('content-type') ?? '').includes('text/event-stream')
    ? (raw
        .split('\n')
        .find((line) => line.startsWith('data:'))
        ?.slice('data:'.length) ?? '{}')
    : raw || '{}';
  const json = JSON.parse(payload) as { result?: { content?: Array<{ text?: string }> } };
  return { status: response.status, text: json.result?.content?.[0]?.text };
}

describe('FrontMCP build target cloudflare redeems workload grants with the auth store Durable Object (workerd)', () => {
  let grant = '';

  beforeAll(async () => {
    if (!fs.existsSync(FRONTMCP_BIN)) {
      throw new Error(`frontmcp CLI not built at ${FRONTMCP_BIN}. Run \`yarn nx build cli\` first.`);
    }
    if (!fs.existsSync(WRANGLER_BIN)) throw new Error(`wrangler not installed at ${WRANGLER_BIN}.`);

    const pair = await generateKeyPair('ES256');
    platformKey = pair.privateKey;
    platformJwks = JSON.stringify({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: KEY_ID, alg: 'ES256' }] });

    committedWranglerToml = fs.readFileSync(WRANGLER_TOML, 'utf8');
    fs.rmSync(path.join(FIXTURE_DIR, 'dist'), { recursive: true, force: true });
    fs.rmSync(path.join(FIXTURE_DIR, '.wrangler'), { recursive: true, force: true });
    execFileSync('node', [FRONTMCP_BIN, 'build', '--target', 'cloudflare'], {
      cwd: FIXTURE_DIR,
      env: { ...process.env, FRONTMCP_LOG_LEVEL: 'error', WAG_PLATFORM_JWKS: platformJwks },
      stdio: 'pipe',
    });
    await startIsolate();
    const metadata = await getJson(AS_METADATA_URL);
    audience = String(metadata['issuer']);
    tokenEndpoint = String(metadata['token_endpoint']);
    resource = String((await getJson(`${BASE_URL}/.well-known/oauth-protected-resource/mcp`))['resource']);
  }, 170000);

  afterAll(async () => {
    await stopIsolate();
    if (committedWranglerToml) fs.writeFileSync(WRANGLER_TOML, committedWranglerToml);
  });

  it('advertises the WAG grant profile', async () => {
    const metadata = await getJson(AS_METADATA_URL);
    expect(metadata['grant_types_supported']).toContain(JWT_BEARER_GRANT_TYPE);
    expect(metadata['authorization_grant_profiles_supported']).toContain(WAG_GRANT_PROFILE);
  });

  it('redeems a grant for a token naming the workload, which calls a tool at /mcp', async () => {
    grant = await workloadGrant();
    const answer = await redeem(grant);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ token_type: 'Bearer', scope: '' });
    expect(answer.body).not.toHaveProperty('refresh_token');
    const accessToken = String(answer.body['access_token']);
    expect(claimsOf(accessToken)).toMatchObject({
      sub: 'wag:platform-x:agent-7',
      gty: WAG_GRANT_PROFILE,
      wag: { iss: PLATFORM_ISSUER, sub: 'agent-7', entry: 'platform-x' },
    });

    const whoami = await callTool(accessToken, 'whoami');
    expect(whoami.status).toBe(200);
    expect(whoami.text).toBe('wag:platform-x:agent-7');
  });

  it('answers a raw body of many distinct parameters within the request deadline', async () => {
    const parameters = Array.from({ length: 50_000 }, (_, index) => `p${index}=v`).join('&');
    const response = await fetch(tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: `grant_type=${encodeURIComponent(JWT_BEARER_GRANT_TYPE)}&${parameters}`,
      signal: AbortSignal.timeout(10000),
    });
    expect(response.status).toBe(400);
  }, 30000);

  it('refuses the same grant in a fresh isolate, from the jti the Durable Object recorded', async () => {
    expect(grant).not.toBe('');
    await restartIsolate();
    const replay = await redeem(grant);
    expect(replay.status).toBe(400);
    expect(replay.body['error']).toBe('invalid_grant');
    expect(String(replay.body['error_description'])).toContain('already redeemed');
    expect(replay.body).not.toHaveProperty('access_token');
    expect(isolatesStarted).toBe(2);
  }, 200000);
});
