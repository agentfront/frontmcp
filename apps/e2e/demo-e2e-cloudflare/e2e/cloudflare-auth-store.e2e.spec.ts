/**
 * E2E: `frontmcp build --target cloudflare` with `deployments[].authStore` (#1620).
 *
 * A `local`-auth sign-in whose steps reach different isolates: `wrangler dev`
 * is stopped and started again between the authorize, callback, token and
 * refresh steps, so each step runs in a fresh isolate with empty memory. Only
 * the auth store Durable Object, kept in wrangler's local state, carries the
 * pending sign-in, the code and the refresh token from one step to the next,
 * and a code redeemed in one isolate is refused in the next.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { bytesToHex, generateCodeVerifier, randomBytes, sha256Base64url } from '@frontmcp/utils';

const ROOT_DIR = path.resolve(__dirname, '../../../..');
const FIXTURE_DIR = path.resolve(__dirname, '..', 'fixture-auth-store');
const WRANGLER_TOML = path.join(FIXTURE_DIR, 'wrangler.toml');
const FRONTMCP_BIN = path.join(ROOT_DIR, 'libs', 'cli', 'dist', 'src', 'core', 'cli.js');
const WRANGLER_BIN = path.join(ROOT_DIR, 'node_modules', '.bin', 'wrangler');
const PORT = 8795;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const CLIENT_ID = 'cf-auth-store-e2e';
const REDIRECT_URI = 'http://127.0.0.1:9/callback';
const JWT_SECRET = bytesToHex(randomBytes(32));

let worker: ChildProcess | undefined;
let workerLog = '';
let committedWranglerToml = '';
let isolatesStarted = 0;
const cookies = new Map<string, string>();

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
    ['dev', '--port', String(PORT), '--ip', '127.0.0.1', '--var', `JWT_SECRET:${JWT_SECRET}`],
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

/** `fetch` that carries the cookies a browser would, as the sign-in binding cookie needs. */
async function browserFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (cookies.size > 0) headers.set('cookie', [...cookies].map(([name, value]) => `${name}=${value}`).join('; '));
  const response = await fetch(url, { ...init, headers, redirect: 'manual', signal: AbortSignal.timeout(15000) });
  for (const setCookie of response.headers.getSetCookie()) {
    const [pair] = setCookie.split(';');
    const separator = pair.indexOf('=');
    if (separator > 0) cookies.set(pair.slice(0, separator).trim(), pair.slice(separator + 1).trim());
  }
  return response;
}

function tokenRequest(body: Record<string, string>): Promise<Response> {
  return browserFetch(`${BASE_URL}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  });
}

describe('FrontMCP build target cloudflare with the auth store Durable Object (workerd)', () => {
  beforeAll(async () => {
    if (!fs.existsSync(FRONTMCP_BIN)) {
      throw new Error(`frontmcp CLI not built at ${FRONTMCP_BIN}. Run \`yarn nx build cli\` first.`);
    }
    if (!fs.existsSync(WRANGLER_BIN)) throw new Error(`wrangler not installed at ${WRANGLER_BIN}.`);

    committedWranglerToml = fs.readFileSync(WRANGLER_TOML, 'utf8');
    fs.rmSync(path.join(FIXTURE_DIR, 'dist'), { recursive: true, force: true });
    fs.rmSync(path.join(FIXTURE_DIR, '.wrangler'), { recursive: true, force: true });
    execFileSync('node', [FRONTMCP_BIN, 'build', '--target', 'cloudflare'], {
      cwd: FIXTURE_DIR,
      env: { ...process.env, FRONTMCP_LOG_LEVEL: 'error' },
      stdio: 'pipe',
    });
    await startIsolate();
  }, 170000);

  afterAll(async () => {
    await stopIsolate();
    if (committedWranglerToml) fs.writeFileSync(WRANGLER_TOML, committedWranglerToml);
  });

  it('wrote the auth store binding and migration and exports its class', () => {
    expect(fs.readFileSync(WRANGLER_TOML, 'utf8')).toContain(
      '[[durable_objects.bindings]]\nname = "FRONTMCP_AUTH_STORE"\nclass_name = "FrontMcpAuthStore"\n\n' +
        '[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["FrontMcpAuthStore"]\n',
    );
    const entry = fs.readFileSync(path.join(FIXTURE_DIR, 'dist', 'cloudflare', 'index.js'), 'utf8');
    expect(entry).toContain('export const FrontMcpAuthStore = worker.AuthStoreDurableObject;');
  });

  it('completes a local sign-in and a refresh whose steps each run in a fresh isolate', async () => {
    const codeVerifier = generateCodeVerifier();
    const authorizeUrl = new URL(`${BASE_URL}/oauth/authorize`);
    authorizeUrl.search = new URLSearchParams({
      response_type: 'code',
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      code_challenge: sha256Base64url(codeVerifier),
      code_challenge_method: 'S256',
      scope: 'read',
    }).toString();
    const loginPage = await browserFetch(authorizeUrl.toString());
    expect(loginPage.status).toBe(200);
    const pendingAuthId = (await loginPage.text()).match(/name="pending_auth_id"\s+value="([^"]+)"/)?.[1] ?? '';
    expect(pendingAuthId).not.toBe('');

    await restartIsolate();
    const callbackUrl = new URL(`${BASE_URL}/oauth/callback`);
    callbackUrl.search = new URLSearchParams({ pending_auth_id: pendingAuthId }).toString();
    const callback = await browserFetch(callbackUrl.toString());
    expect([302, 303]).toContain(callback.status);
    const code = new URL(callback.headers.get('location') ?? BASE_URL).searchParams.get('code') ?? '';
    expect(code).not.toBe('');

    await restartIsolate();
    const exchange = await tokenRequest({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
      code_verifier: codeVerifier,
    });
    expect(exchange.status).toBe(200);
    const tokens = (await exchange.json()) as { access_token?: string; refresh_token?: string };
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.refresh_token).toBeTruthy();

    await restartIsolate();
    const refreshed = await tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token ?? '',
      client_id: CLIENT_ID,
    });
    expect(refreshed.status).toBe(200);
    expect(((await refreshed.json()) as { access_token?: string }).access_token).toBeTruthy();

    const replayedCode = await tokenRequest({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
      code_verifier: codeVerifier,
    });
    expect(replayedCode.status).toBe(400);
    expect(isolatesStarted).toBe(4);
  }, 400000);
});
