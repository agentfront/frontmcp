/**
 * E2E: a remote app that people sign in at as themselves (`remoteAuth: { mode: 'enterprise' }`) on workerd.
 *
 * People sign in to the Worker through an identity provider. One isolate serves them all, and each request may use only
 * its own I/O: tokens, upstream sessions and lists that are kept for a person are used by that person's later requests,
 * also when those overlap, and by nobody else. The auth store Durable Object keeps the sign-ins, so a fresh isolate
 * signs the same people in at the remote again.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import * as path from 'node:path';

import { bytesToHex, randomBytes, sha256Base64url } from '@frontmcp/utils';

import { IdentityProvider } from '../../demo-e2e-enterprise-auth/src/idp';
import { EnterpriseRemote } from './helpers/enterprise-remote';

const ROOT_DIR = path.resolve(__dirname, '../../../..');
const FIXTURE_DIR = path.resolve(__dirname, '..', 'fixture-enterprise-remote');
const WRANGLER_TOML = path.join(FIXTURE_DIR, 'wrangler.toml');
const FRONTMCP_BIN = path.join(ROOT_DIR, 'libs', 'cli', 'dist', 'src', 'core', 'cli.js');
const WRANGLER_BIN = path.join(ROOT_DIR, 'node_modules', '.bin', 'wrangler');
const REDIRECT_URI = 'http://127.0.0.1:5555/cb';
const PEOPLE = ['ada', 'grace'];
const CLIENT_SECRET = bytesToHex(randomBytes(32));
const JWT_SECRET = bytesToHex(randomBytes(32));

let baseUrl = '';
let worker: ChildProcess | undefined;
let workerLog = '';
let committedWranglerToml = '';
let idp: IdentityProvider;
const remote = new EnterpriseRemote();

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function answers(): Promise<boolean> {
  return fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(1000) }).then(
    (response) => response.ok,
    () => false,
  );
}

async function until(condition: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

async function startIsolate(): Promise<void> {
  const vars = { ...fixtureEnv(), JWT_SECRET, FRONTMCP_PUBLIC_URL: baseUrl };
  worker = spawn(
    WRANGLER_BIN,
    [
      'dev',
      ...['--port', new URL(baseUrl).port, '--ip', '127.0.0.1', '--inspector-port', String(await freePort())],
      ...Object.entries(vars).flatMap(([name, value]) => ['--var', `${name}:${value}`]),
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
  if (!(await until(answers, 150000))) {
    throw new Error(`worker did not become ready. wrangler output:\n${workerLog.slice(-4000)}`);
  }
}

/** Ends wrangler and workerd, which runs in the same process group. */
async function stopIsolate(): Promise<void> {
  const pid = worker?.pid;
  worker = undefined;
  if (pid === undefined) return;
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-pid, name);
    } catch {
      // It has ended
    }
  };
  signal('SIGTERM');
  const ended = await until(async () => !(await answers()), 10000);
  signal('SIGKILL');
  if (!ended && !(await until(async () => !(await answers()), 5000))) throw new Error('the worker did not stop');
}

const fixtureEnv = () => ({ IDP_ISSUER: idp.issuer, REMOTE_ORIGIN: remote.origin, CLIENT_SECRET });

/** A browser that keeps the Worker's cookies and stops at every redirect. */
function browser() {
  const cookies = new Map<string, string>();
  return async (url: string, form?: Record<string, string>): Promise<Response> => {
    const cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    const response = await fetch(url, {
      method: form ? 'POST' : 'GET',
      redirect: 'manual',
      headers: { cookie, origin: baseUrl },
      ...(form && { body: new URLSearchParams(form) }),
      signal: AbortSignal.timeout(15000),
    });
    for (const line of response.headers.getSetCookie()) {
      const [name, value] = line.split(';')[0].split('=');
      cookies.set(name, value);
    }
    return response;
  };
}

function locationOf(response: Response): string {
  const location = response.headers.get('location');
  if (!location) throw new Error(`expected a redirect, got HTTP ${response.status}`);
  return location;
}

const fieldOf = (html: string, name: string) =>
  new RegExp(`<input[^>]*name="${name}"[^>]*value="([^"]*)"`).exec(html)?.[1] ?? '';

/** Signs a person in to the Worker through the identity provider, as an MCP client does; returns the access token. */
async function signIn(login: string): Promise<string> {
  const registration = await fetch(`${baseUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: 'none' }),
  });
  const { client_id: clientId } = (await registration.json()) as { client_id: string };
  const verifier = bytesToHex(randomBytes(32));
  const visit = browser();
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: 'openid',
    state: 'client-state',
    code_challenge: sha256Base64url(verifier),
    code_challenge_method: 'S256',
  });
  const atProvider = new URL(locationOf(await visit(`${baseUrl}/oauth/authorize?${query}`)));
  atProvider.searchParams.set('login_hint', login);
  const page = await visit(locationOf(await visit(atProvider.href)));
  const html = await page.text();
  const approved = await visit(`${baseUrl}/oauth/provider/_consent/callback`, {
    csrf: fieldOf(html, 'csrf'),
    consent_session: fieldOf(html, 'consent_session'),
  });
  const code = new URL(locationOf(approved)).searchParams.get('code') ?? '';
  const answer = await visit(`${baseUrl}/oauth/token`, {
    grant_type: 'authorization_code',
    code,
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_verifier: verifier,
  });
  expect(answer.status).toBe(200);
  return ((await answer.json()) as { access_token: string }).access_token;
}

async function rpc(token: string, method: string, params: Record<string, unknown> = {}) {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
      ...(typeof params['name'] === 'string' && { 'mcp-name': params['name'] }),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
    signal: AbortSignal.timeout(20000),
  });
  const raw = await response.text();
  const data = raw.split('\n').find((line) => line.startsWith('data:'));
  return JSON.parse(data ? data.slice('data:'.length) : raw) as {
    result?: { tools?: Array<{ name: string }>; content?: Array<{ text?: string }> };
    error?: { code: number; message: string };
  };
}

const toolsOf = async (token: string) => (await rpc(token, 'tools/list')).result?.tools?.map(({ name }) => name).sort();
const call = async (token: string, name: string) => {
  const { result, error } = await rpc(token, 'tools/call', { name, arguments: {} });
  return result?.content?.[0]?.text ?? error;
};

describe('a remote app that signs in the person who calls, on workerd', () => {
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    if (!fs.existsSync(FRONTMCP_BIN)) {
      throw new Error(`frontmcp CLI not built at ${FRONTMCP_BIN}. Run \`yarn nx build cli\` first.`);
    }
    if (!fs.existsSync(WRANGLER_BIN)) throw new Error(`wrangler not installed at ${WRANGLER_BIN}.`);
    baseUrl = `http://127.0.0.1:${await freePort()}`;
    await remote.start();
    idp = await IdentityProvider.start({
      clients: [
        {
          clientId: 'gateway',
          clientSecret: CLIENT_SECRET,
          redirectUris: [`${baseUrl}/oauth/provider/idp/callback`],
          clientIdAt: { [remote.origin]: 'gateway-at-remote' },
        },
      ],
      people: PEOPLE.map((login) => ({ login, sub: login })),
      rules: [{ clientId: 'gateway', audience: remote.origin, scopes: ['mail.read'] }],
    });

    committedWranglerToml = fs.readFileSync(WRANGLER_TOML, 'utf8');
    fs.rmSync(path.join(FIXTURE_DIR, 'dist'), { recursive: true, force: true });
    fs.rmSync(path.join(FIXTURE_DIR, '.wrangler'), { recursive: true, force: true });
    execFileSync('node', [FRONTMCP_BIN, 'build', '--target', 'cloudflare'], {
      cwd: FIXTURE_DIR,
      env: { ...process.env, FRONTMCP_LOG_LEVEL: 'error', ...fixtureEnv() },
      stdio: 'pipe',
    });
    await startIsolate();
    for (const login of PEOPLE) tokens[login] = await signIn(login);
  }, 170000);

  afterAll(async () => {
    await stopIsolate();
    await idp?.stop();
    await remote.stop();
    if (committedWranglerToml) fs.writeFileSync(WRANGLER_TOML, committedWranglerToml);
  });

  afterEach(() => expect(remote.mixUps).toEqual([]));

  it('lists and answers each person their own, however their requests overlap', async () => {
    expect(remote.calls).toEqual([]);
    await expect(Promise.all(PEOPLE.map((login) => toolsOf(tokens[login])))).resolves.toEqual([
      ['mail.only-ada', 'mail.whoami', 'whoami'],
      ['mail.only-grace', 'mail.whoami', 'whoami'],
    ]);
    const rounds = Array.from({ length: 5 }, () => PEOPLE).flat();
    await expect(Promise.all(rounds.map((login) => call(tokens[login], 'mail.whoami')))).resolves.toEqual(
      rounds.map((login) => `${login} at the remote: whoami`),
    );
    expect([...remote.redeemed].sort()).toEqual(PEOPLE);
  });

  it("answers another person's tool as unknown", async () => {
    remote.calls.length = 0;
    await expect(call(tokens['grace'], 'mail.only-ada')).resolves.toMatchObject({ code: -32602 });
    expect(remote.calls.filter((made) => made.startsWith('tools/call'))).toEqual([]);
  });

  it('signs a person in once more when their token ends while calls run', async () => {
    remote.endTokens();
    remote.redeemed.length = 0;
    const calls = PEOPLE.flatMap((login) => [login, login, login]);
    await expect(Promise.all(calls.map((login) => call(tokens[login], 'mail.whoami')))).resolves.toEqual(
      calls.map((login) => `${login} at the remote: whoami`),
    );
    expect([...remote.redeemed].sort()).toEqual(PEOPLE);
  });

  it('signs them in at the remote again from a fresh isolate, which kept no token', async () => {
    remote.redeemed.length = 0;
    await stopIsolate();
    await startIsolate();
    await expect(Promise.all(PEOPLE.map((login) => call(tokens[login], 'mail.whoami')))).resolves.toEqual(
      PEOPLE.map((login) => `${login} at the remote: whoami`),
    );
    expect([...remote.redeemed].sort()).toEqual(PEOPLE);
  }, 200000);

  it('tells a person the identity provider wants to see again to sign in again, and serves the others', async () => {
    idp.rules = [
      {
        clientId: 'gateway',
        audience: remote.origin,
        people: ['ada'],
        scopes: ['mail.read'],
        refuse: 'login_required',
      },
      { clientId: 'gateway', audience: remote.origin, scopes: ['mail.read'] },
    ];
    remote.endTokens();
    await expect(call(tokens['ada'], 'mail.whoami')).resolves.toContain('sign in again to this server');
    await expect(toolsOf(tokens['ada'])).resolves.toContain('whoami');
    await expect(call(tokens['grace'], 'mail.whoami')).resolves.toBe('grace at the remote: whoami');
  });
});
