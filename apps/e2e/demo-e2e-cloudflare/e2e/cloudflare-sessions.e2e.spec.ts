/**
 * E2E: `frontmcp build --target cloudflare` with `deployments[].sessions` (#1620).
 *
 * Builds the fixture with the real CLI, checks the binding and migration the
 * build wrote into wrangler.toml, boots the Worker in workerd via `wrangler dev`,
 * and drives an MCP 2025-06-18 session through the session Durable Object:
 * the session id, a later request in the same session, and a notification on
 * the standalone GET stream.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT_DIR = path.resolve(__dirname, '../../../..');
const FIXTURE_DIR = path.resolve(__dirname, '..', 'fixture-sessions');
const WRANGLER_TOML = path.join(FIXTURE_DIR, 'wrangler.toml');
const FRONTMCP_BIN = path.join(ROOT_DIR, 'libs', 'cli', 'dist', 'src', 'core', 'cli.js');
const WRANGLER_BIN = path.join(ROOT_DIR, 'node_modules', '.bin', 'wrangler');
const PORT = 8794;
const MCP_URL = `http://127.0.0.1:${PORT}/mcp`;
const PROTOCOL = '2025-06-18';
const MCP_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  'mcp-protocol-version': PROTOCOL,
};

type JsonRpcResponse = {
  result?: { content?: Array<{ text?: string }>; tools?: Array<{ name: string }> };
  error?: { code: number; message: string };
};

let worker: ChildProcess | undefined;
let workerLog = '';
let committedWranglerToml = '';
let builtWranglerToml = '';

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

async function post(body: unknown, sessionId?: string): Promise<{ response: Response; json: JsonRpcResponse }> {
  const response = await fetch(MCP_URL, {
    method: 'POST',
    headers: { ...MCP_HEADERS, ...(sessionId && { 'mcp-session-id': sessionId }) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  return { response, json: await readMcp(response) };
}

async function openSession(): Promise<string> {
  const { response } = await post({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'cf-sessions-e2e', version: '1.0.0' } },
  });
  const sessionId = response.headers.get('mcp-session-id');
  if (!sessionId) throw new Error(`initialize returned no Mcp-Session-Id (status ${response.status})`);
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId);
  return sessionId;
}

async function readStreamUntil(stream: ReadableStream<Uint8Array>, marker: string, timeoutMs: number): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let received = '';
  const timer = setTimeout(() => void reader.cancel(), timeoutMs);
  try {
    while (!received.includes(marker)) {
      const { done, value } = await reader.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
    }
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => undefined);
  }
  return received;
}

describe('FrontMCP build target cloudflare with Durable Object sessions (workerd)', () => {
  beforeAll(async () => {
    if (!fs.existsSync(FRONTMCP_BIN)) {
      throw new Error(`frontmcp CLI not built at ${FRONTMCP_BIN}. Run \`yarn nx build cli\` first.`);
    }
    if (!fs.existsSync(WRANGLER_BIN)) {
      throw new Error(`wrangler not installed at ${WRANGLER_BIN}.`);
    }

    committedWranglerToml = fs.readFileSync(WRANGLER_TOML, 'utf8');
    fs.rmSync(path.join(FIXTURE_DIR, 'dist'), { recursive: true, force: true });
    fs.rmSync(path.join(FIXTURE_DIR, '.wrangler'), { recursive: true, force: true });
    execFileSync('node', [FRONTMCP_BIN, 'build', '--target', 'cloudflare'], {
      cwd: FIXTURE_DIR,
      env: { ...process.env, FRONTMCP_LOG_LEVEL: 'error' },
      stdio: 'pipe',
    });
    builtWranglerToml = fs.readFileSync(WRANGLER_TOML, 'utf8');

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

  afterAll(() => {
    if (committedWranglerToml) fs.writeFileSync(WRANGLER_TOML, committedWranglerToml);
    if (!worker?.pid) return;
    try {
      process.kill(-worker.pid, 'SIGTERM');
    } catch {
      worker.kill('SIGTERM');
    }
  });

  it('wrote the binding and migration after the sections the fixture declares', () => {
    expect(builtWranglerToml.startsWith(committedWranglerToml)).toBe(true);
    expect(builtWranglerToml.slice(committedWranglerToml.length)).toBe(
      '\n[[durable_objects.bindings]]\nname = "FRONTMCP_SESSIONS"\nclass_name = "FrontMcpSession"\n\n' +
        '[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["FrontMcpSession"]\n',
    );
  });

  it('exports the session Durable Object class from the entry', () => {
    const entry = fs.readFileSync(path.join(FIXTURE_DIR, 'dist', 'cloudflare', 'index.js'), 'utf8');
    expect(entry).toContain('export const FrontMcpSession = worker.SessionDurableObject;');
  });

  it('gives a 2025-06-18 initialize a session id that later requests keep', async () => {
    const sessionId = await openSession();

    const { response, json } = await post(
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'whoami', arguments: {} } },
      sessionId,
    );

    expect(response.status).toBe(200);
    expect(json.result?.content?.[0]?.text).toBe(sessionId);
  });

  it('serves a second request of the session from the same Durable Object', async () => {
    const sessionId = await openSession();

    const first = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, sessionId);
    const second = await post({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }, sessionId);

    expect(first.json.result?.tools?.map((tool) => tool.name).sort()).toEqual(['announce', 'whoami']);
    expect(second.json.result?.tools?.map((tool) => tool.name).sort()).toEqual(['announce', 'whoami']);
  });

  it('refuses a request whose session id no session has', async () => {
    const { response } = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, 'no-such-session');
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
  });

  it("delivers a notification on the session's standalone GET stream", async () => {
    const sessionId = await openSession();
    const stream = await fetch(MCP_URL, {
      method: 'GET',
      headers: { accept: 'text/event-stream', 'mcp-protocol-version': PROTOCOL, 'mcp-session-id': sessionId },
    });
    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toContain('text/event-stream');

    const received = readStreamUntil(stream.body as ReadableStream<Uint8Array>, 'list_changed', 15000);
    const { json } = await post(
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'announce', arguments: { note: 'e2e' } } },
      sessionId,
    );

    expect(json.result?.content?.[0]?.text).toBe('announced e2e');
    expect(await received).toContain('notifications/resources/list_changed');
  });
});
