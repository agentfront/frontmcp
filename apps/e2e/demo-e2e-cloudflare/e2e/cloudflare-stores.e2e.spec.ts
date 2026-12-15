/**
 * E2E: `frontmcp build --target cloudflare` with `deployments[].storage` (#1632).
 *
 * The server keeps rate-limit counts in the Durable Object store, Remember in D1 and cached results in KV. `wrangler
 * dev` is stopped and started again between the writes and the reads, so the reads run in a fresh isolate with empty
 * memory: only the Durable Object, the D1 database and the KV namespace, kept in wrangler's local state, carry them.
 * A tool also runs five compare-and-sets and five counts at once on the D1 and Durable Object stores; others set a
 * value and its TTL in one compare-and-set, and keep keys in a D1 table named by an SQL keyword. Another runs the WAG
 * registry races of the Redis e2e (eight registry instances writing one issuer record at once) on D1 and the Durable
 * Object store.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { wagRegistryRaceExpectation } from '../fixture-stores/src/wag-registry-races';

const ROOT_DIR = path.resolve(__dirname, '../../../..');
const FIXTURE_DIR = path.resolve(__dirname, '..', 'fixture-stores');
const WRANGLER_TOML = path.join(FIXTURE_DIR, 'wrangler.toml');
const FRONTMCP_BIN = path.join(ROOT_DIR, 'libs', 'cli', 'dist', 'src', 'core', 'cli.js');
const WRANGLER_BIN = path.join(ROOT_DIR, 'node_modules', '.bin', 'wrangler');
const PORT = 8796;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const REMEMBER_SECRET = 'cf-stores-e2e-remember-secret-0123456789';

let worker: ChildProcess | undefined;
let workerLog = '';
let committedWranglerToml = '';
let isolatesStarted = 0;

interface ToolAnswer {
  text?: string;
  isError?: boolean;
  code?: string;
}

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
    ['dev', '--port', String(PORT), '--ip', '127.0.0.1', '--var', `REMEMBER_SECRET:${REMEMBER_SECRET}`],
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
  signalGroup(running, 'SIGKILL');
  running.stdout?.destroy();
  running.stderr?.destroy();
  await waitForPortClosed(10000);
}

async function callTool(name: string, args: Record<string, unknown> = {}): Promise<ToolAnswer> {
  const response = await fetch(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.text();
  const data = body.split('\n').find((line) => line.startsWith('data:'));
  const message = JSON.parse(data ? data.slice('data:'.length) : body) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }>; _meta?: { code?: string } };
  };
  return {
    text: message.result?.content?.[0]?.text,
    isError: message.result?.isError,
    code: message.result?._meta?.code,
  };
}

describe('FrontMCP build target cloudflare with KV, D1 and Durable Object stores (workerd)', () => {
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

  it('wrote the KV, D1 and Durable Object bindings and exports the store class', () => {
    const wranglerToml = fs.readFileSync(WRANGLER_TOML, 'utf8');
    expect(wranglerToml).toContain(
      '[[durable_objects.bindings]]\nname = "FRONTMCP_STORE"\nclass_name = "FrontMcpStore"\n\n' +
        '[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["FrontMcpStore"]\n',
    );
    expect(wranglerToml).toContain('[[kv_namespaces]]\nbinding = "FRONTMCP_KV"\n');
    expect(wranglerToml).toContain('[[d1_databases]]\nbinding = "FRONTMCP_DB"\ndatabase_name = "frontmcp"\n');
    const entry = fs.readFileSync(path.join(FIXTURE_DIR, 'dist', 'cloudflare', 'index.js'), 'utf8');
    expect(entry).toContain('export const FrontMcpStore = worker.StorageDurableObject;');
  });

  it.each(['cloudflare-d1', 'cloudflare-durable-object'])(
    'lets one of five concurrent compare-and-sets win and counts five at once without loss on %s',
    async (type) => {
      const answer = await callTool('race', { type, key: `race-${type}` });

      expect(JSON.parse(answer.text ?? '{}')).toEqual({ won: 1, counts: [1, 2, 3, 4, 5] });
    },
  );

  it.each(['cloudflare-d1', 'cloudflare-durable-object'])(
    'sets a value and its TTL in one compare-and-set on %s',
    async (type) => {
      const answer = await callTool('expiring_set', { type, key: `expiring-${type}` });

      const { stored, ttl } = JSON.parse(answer.text ?? '{}') as { stored: boolean; ttl: number };
      expect(stored).toBe(true);
      expect(ttl).toBeGreaterThan(100);
      expect(ttl).toBeLessThanOrEqual(120);
    },
  );

  it.each([
    ['cloudflare-d1', 'd1'],
    ['cloudflare-durable-object', 'durable-object'],
  ])('loses no concurrent WAG registry update and lets one of two same-id adds win on %s', async (type, runId) => {
    const answer = await callTool('wag_registry_races', { type, runId });

    expect(answer.isError).toBeFalsy();
    expect(JSON.parse(answer.text ?? '{}')).toEqual(wagRegistryRaceExpectation(runId));
  });

  it('keeps keys in a D1 table whose name is an SQL keyword', async () => {
    const answer = await callTool('keyword_table');

    expect(JSON.parse(answer.text ?? '{}')).toEqual({ value: 'open', keys: ['ticket'] });
  });

  it('keeps rate-limit counts, Remember and the cache for the next isolate', async () => {
    expect((await callTool('limited')).text).toBe('ok');
    expect((await callTool('limited')).text).toBe('ok');
    expect((await callTool('note_set', { note: 'kept in D1' })).text).toBe('kept');
    const stamp = (await callTool('stamp')).text;
    expect(stamp).toMatch(/^[0-9a-f-]{36}$/);

    await stopIsolate();
    await startIsolate();

    const refused = await callTool('limited');
    expect(refused.isError).toBe(true);
    expect(refused.code).toBe('RATE_LIMIT_EXCEEDED');
    expect((await callTool('note_get')).text).toBe('kept in D1');
    expect((await callTool('stamp')).text).toBe(stamp);
    expect(isolatesStarted).toBe(2);
  }, 400000);
});
