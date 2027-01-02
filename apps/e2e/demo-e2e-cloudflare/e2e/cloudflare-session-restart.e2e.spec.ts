/**
 * E2E: a session outlives the restart of its Durable Object.
 *
 * Builds the fixture with the real CLI and runs it in workerd via `wrangler dev`, which is stopped and started again
 * between two requests of one session: a new process, so only the object's storage, kept in wrangler's local state,
 * carries the session over. The identity provider's keys are served from this process. A second part runs the Worker
 * with a short `transport.sessions.idleTimeoutMs`, so the object's alarm deletes a session that is no longer used.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

const ROOT_DIR = path.resolve(__dirname, '../../../..');
const FIXTURE_DIR = path.resolve(__dirname, '..', 'fixture-session-restart');
const WRANGLER_TOML = path.join(FIXTURE_DIR, 'wrangler.toml');
const FRONTMCP_BIN = path.join(ROOT_DIR, 'libs', 'cli', 'dist', 'src', 'core', 'cli.js');
const WRANGLER_BIN = path.join(ROOT_DIR, 'node_modules', '.bin', 'wrangler');
const PORT = 8798;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const PROVIDER_PORT = 8799;
const PROVIDER = `http://127.0.0.1:${PROVIDER_PORT}`;
const PROTOCOL = '2025-06-18';
const SHORT_IDLE_TIMEOUT_MS = 2000;
/** Without one, a local Worker seals the session ids with a value of its process, so no id outlives it. */
const SESSION_SECRET = 'cf-session-restart-e2e-secret-0123456789';

interface RpcAnswer {
  status: number;
  result?: { structuredContent?: Record<string, unknown>; isError?: boolean; tools?: unknown[] };
  error?: { message: string };
}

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
  provider = http.createServer((req, res) => {
    const isKeys = req.url?.split('?')[0] === '/jwks';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(isKeys ? { keys: [jwk] } : { issuer: PROVIDER, jwks_uri: `${PROVIDER}/jwks` }));
  });
  await new Promise<void>((resolve) => provider?.listen(PROVIDER_PORT, '127.0.0.1', resolve));
}

async function answersHealthz(): Promise<boolean> {
  try {
    return (await fetch(`${BASE_URL}/healthz`, { signal: AbortSignal.timeout(1000) })).ok;
  } catch {
    return false;
  }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function startWorker(vars: string[] = []): Promise<void> {
  const settings = [`MCP_SESSION_SECRET:${SESSION_SECRET}`, ...vars].flatMap((setting) => ['--var', setting]);
  const started = spawn(WRANGLER_BIN, ['dev', '--port', String(PORT), '--ip', '127.0.0.1', ...settings], {
    cwd: FIXTURE_DIR,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
    detached: true,
    stdio: 'pipe',
  });
  worker = started;
  started.stdout?.on('data', (chunk) => (workerLog += chunk.toString()));
  started.stderr?.on('data', (chunk) => (workerLog += chunk.toString()));
  const deadline = Date.now() + 150000;
  while (Date.now() < deadline && started.exitCode === null) {
    if (await answersHealthz()) return;
    await pause(500);
  }
  throw new Error(`worker did not become ready. wrangler output:\n${workerLog.slice(-4000)}`);
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    process.kill(-(child.pid as number), signal);
  } catch {
    child.kill(signal);
  }
}

async function stopWorker(): Promise<void> {
  const running = worker;
  worker = undefined;
  if (!running?.pid) return;
  const exited = new Promise((resolve) => (running.exitCode === null ? running.once('exit', resolve) : resolve(0)));
  signalGroup(running, 'SIGTERM');
  await Promise.race([exited, pause(10000)]);
  signalGroup(running, 'SIGKILL');
  running.stdout?.destroy();
  running.stderr?.destroy();
  const deadline = Date.now() + 10000;
  while (await answersHealthz()) {
    if (Date.now() > deadline) throw new Error(`port ${PORT} still answers after wrangler dev exited`);
    await pause(250);
  }
}

function send(
  method: 'GET' | 'POST' | 'DELETE',
  token: string,
  sessionId: string | undefined,
  body?: unknown,
): Promise<Response> {
  return fetch(`${BASE_URL}/mcp`, {
    method,
    headers: {
      accept: method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream',
      'mcp-protocol-version': PROTOCOL,
      authorization: `Bearer ${token}`,
      ...(body !== undefined && { 'content-type': 'application/json' }),
      ...(sessionId && { 'mcp-session-id': sessionId }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30000),
  });
}

async function call(
  token: string,
  sessionId: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<RpcAnswer> {
  const response = await send('POST', token, sessionId, { jsonrpc: '2.0', id: 2, method, params });
  const text = await response.text();
  const data = text.split('\n').find((line) => line.startsWith('data:'));
  return { status: response.status, ...JSON.parse(data ? data.slice('data:'.length) : text) };
}

const describeSession = (token: string, sessionId: string) =>
  call(token, sessionId, 'tools/call', { name: 'describe_session', arguments: {} });

const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: PROTOCOL,
    capabilities: { roots: { listChanged: true } },
    clientInfo: { name: 'claude-desktop', version: '1.2.3' },
  },
};

async function openSession(token: string): Promise<string> {
  const opened = await send('POST', token, undefined, initialize);
  await opened.text();
  const sessionId = opened.headers.get('mcp-session-id');
  if (!sessionId) throw new Error(`initialize returned no Mcp-Session-Id (status ${opened.status})`);
  await (await send('POST', token, sessionId, { jsonrpc: '2.0', method: 'notifications/initialized' })).text();
  return sessionId;
}

async function readUntil(stream: Response, marker: string): Promise<string> {
  const reader = (stream.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let received = '';
  while (!received.includes(marker)) {
    const { done, value } = await reader.read();
    if (done) break;
    received += decoder.decode(value, { stream: true });
  }
  await reader.cancel().catch(() => undefined);
  return received;
}

async function expectUnknownSession(response: Response): Promise<void> {
  expect(response.status).toBe(404);
  expect(((await response.json()) as RpcAnswer).error?.message).toBe('Session not found');
}

const toolsList = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };

describe('Durable Object sessions across a restart of workerd', () => {
  beforeAll(async () => {
    if (!fs.existsSync(FRONTMCP_BIN)) {
      throw new Error(`frontmcp CLI not built at ${FRONTMCP_BIN}. Run \`yarn nx build cli\` first.`);
    }
    if (!fs.existsSync(WRANGLER_BIN)) throw new Error(`wrangler not installed at ${WRANGLER_BIN}.`);
    await startProvider();

    committedWranglerToml = fs.readFileSync(WRANGLER_TOML, 'utf8');
    fs.rmSync(path.join(FIXTURE_DIR, 'dist'), { recursive: true, force: true });
    fs.rmSync(path.join(FIXTURE_DIR, '.wrangler'), { recursive: true, force: true });
    execFileSync('node', [FRONTMCP_BIN, 'build', '--target', 'cloudflare'], {
      cwd: FIXTURE_DIR,
      env: { ...process.env, FRONTMCP_LOG_LEVEL: 'error' },
      stdio: 'pipe',
    });
    await startWorker();
  }, 170000);

  afterAll(async () => {
    await stopWorker();
    await new Promise((resolve) => (provider ? provider.close(resolve) : resolve(undefined)));
    if (committedWranglerToml) fs.writeFileSync(WRANGLER_TOML, committedWranglerToml);
  });

  it('go on for their owner alone, with what the client declared, chose and subscribed to', async () => {
    const owner = await sign('acme');
    const sessionId = await openSession(owner);
    await call(owner, sessionId, 'resources/subscribe', { uri: 'orders://open' });
    await call(owner, sessionId, 'logging/setLevel', { level: 'warning' });
    const before = await describeSession(owner, sessionId);
    expect(before.result?.structuredContent).toMatchObject({
      sessionId,
      client: { name: 'claude-desktop', version: '1.2.3' },
      capabilities: { roots: { listChanged: true } },
      platform: 'claude',
      logLevel: 'warning',
    });

    await stopWorker();
    await startWorker();

    await expectUnknownSession(await send('POST', await sign('globex'), sessionId, toolsList));
    const [after, listed] = await Promise.all([
      describeSession(owner, sessionId),
      call(owner, sessionId, 'tools/list'),
    ]);
    expect(after.result?.structuredContent).toEqual(before.result?.structuredContent);
    expect(listed.result?.tools).toHaveLength(4);

    const stream = await send('GET', owner, sessionId);
    expect(stream.status).toBe(200);
    const received = readUntil(stream, 'orders://open');
    await call(owner, sessionId, 'tools/call', { name: 'add_order', arguments: {} });
    expect(await received).toContain('notifications/resources/updated');
  });

  it('have CONTEXT providers of their own, which last from one request to the next', async () => {
    const owner = await sign('acme');
    const [first, second] = [await openSession(owner), await openSession(owner)];
    const readNotes = async (sessionId: string) =>
      (await call(owner, sessionId, 'tools/call', { name: 'read_notes', arguments: {} })).result?.structuredContent;

    const notes = await readNotes(first);

    expect(notes).toMatchObject({ keys: 1, session: first });
    expect(await readNotes(first)).toEqual(notes);
    expect(await readNotes(second)).toMatchObject({ id: expect.not.stringMatching(String(notes?.['id'])) });
  });

  it('stay limited to the tools of the skill their client activated', async () => {
    const owner = await sign('acme');
    const sessionId = await openSession(owner);
    const skill = { skillIds: ['take-orders'], activateSession: true, policyMode: 'strict' };
    await call(owner, sessionId, 'frontmcp/skills/load', skill);

    await stopWorker();
    await startWorker();

    expect((await call(owner, sessionId, 'initialize', initialize.params)).status).toBe(400);
    const allowed = await call(owner, sessionId, 'tools/call', { name: 'add_order', arguments: {} });
    const refused = await call(owner, sessionId, 'tools/call', { name: 'cancel_orders', arguments: {} });
    expect(allowed.result?.structuredContent).toEqual({ added: true });
    expect(refused.result?.isError).toBe(true);
  });

  const initializeWith = (owner: string, note: string) => {
    const capabilities = { experimental: { notes: { note } } };
    return send('POST', owner, undefined, { ...initialize, params: { ...initialize.params, capabilities } });
  };

  it('keep up to 64000 characters of what the client declares, in any script', async () => {
    const owner = await sign('acme');
    const refused = await initializeWith(owner, 'x'.repeat(64_000));
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('SESSION_DATA_TOO_LARGE');
    const opened = await initializeWith(owner, '漢'.repeat(63_900));
    await opened.text();
    const sessionId = opened.headers.get('mcp-session-id') ?? '';

    await stopWorker();
    await startWorker();

    expect((await call(owner, sessionId, 'tools/list')).status).toBe(200);
  });

  it('take one of two subscriptions sent at once that are too long together', async () => {
    const owner = await sign('acme');
    // Room for one of the two
    const openFullSession = async () => {
      const opened = await initializeWith(owner, 'x'.repeat(57_000));
      await opened.text();
      return opened.headers.get('mcp-session-id') ?? '';
    };
    const sessionIds = await Promise.all(Array.from({ length: 10 }, openFullSession));
    const subscribe = async (sessionId: string, id: string) => {
      const params = { uri: `orders://by-id/${id.repeat(4_000)}` };
      const answer = await send('POST', owner, sessionId, {
        jsonrpc: '2.0',
        id,
        method: 'resources/subscribe',
        params,
      });
      return (await answer.text()).includes('"result"');
    };

    const taken = await Promise.all(
      sessionIds.map((sessionId) => Promise.all([subscribe(sessionId, 'a'), subscribe(sessionId, 'b')])),
    );
    await stopWorker();
    await startWorker();

    expect(taken.map((answers) => answers.filter(Boolean).length)).toEqual(sessionIds.map(() => 1));
    const statuses = sessionIds.map(async (sessionId) => (await call(owner, sessionId, 'tools/list')).status);
    expect(await Promise.all(statuses)).toEqual(sessionIds.map(() => 200));
  });

  it('do not come back once their owner ended them', async () => {
    const owner = await sign('acme');
    const sessionId = await openSession(owner);
    expect((await send('DELETE', owner, sessionId)).status).toBe(200);

    await stopWorker();
    await startWorker();

    await expectUnknownSession(await send('POST', owner, sessionId, toolsList));
    await expectUnknownSession(await send('POST', owner, sessionId, initialize));
    await expectUnknownSession(await send('GET', owner, sessionId));
  });

  it('expire after transport.sessions.idleTimeoutMs without a request or an open stream', async () => {
    await stopWorker();
    await startWorker([`SESSION_IDLE_TIMEOUT_MS:${SHORT_IDLE_TIMEOUT_MS}`]);
    const owner = await sign('acme');
    const [listening, idle] = [await openSession(owner), await openSession(owner)];
    const stream = await send('GET', owner, listening);

    await pause(3 * SHORT_IDLE_TIMEOUT_MS);

    await expectUnknownSession(await send('POST', owner, idle, toolsList));
    expect((await call(owner, listening, 'tools/list')).status).toBe(200);
    await stream.body?.cancel();
  });
});
