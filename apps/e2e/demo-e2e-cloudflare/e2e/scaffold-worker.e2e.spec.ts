/**
 * E2E: a fresh `frontmcp create --target cloudflare` app, installed outside the workspace from the packed packages
 * as a deploy installs it, builds with its own `frontmcp`, deploys and serves (#1948). Inside the monorepo every optional peer
 * (croner, ...) resolves from the workspace's node_modules, so a bundle that needs one passes the other Worker
 * e2e; here a missing optional peer fails `wrangler deploy`. Its bundle and a one-tool `@frontmcp/edge` Worker's hold no
 * Node-only module (#1623). In `wrangler dev` it answers clients on each protocol just as it was created, and with
 * `notifications` switched on as its config says.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT_DIR = path.resolve(__dirname, '../../../..');
const FRONTMCP_BIN = path.join(ROOT_DIR, 'libs', 'cli', 'dist', 'src', 'core', 'cli.js');
const WRANGLER_BIN = path.join(ROOT_DIR, 'node_modules', '.bin', 'wrangler');
const INSTALL_SCAFFOLD = path.join(__dirname, 'helpers', 'install-scaffold.mjs');
const NODE_ONLY_CHECK = path.join(ROOT_DIR, 'scripts', 'check-worker-node-only.mjs');
const EDGE_WORKER = path.join(ROOT_DIR, 'scripts', 'bench-footprint', 'fixtures', 'edge-worker.mjs');
const PORT = 8796;
const BASE_URL = `http://127.0.0.1:${PORT}`;
// Nx sets FORCE_COLOR, which wins over NO_COLOR
const WRANGLER_ENV = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1', NO_COLOR: '1', FORCE_COLOR: '0' };

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-cf-scaffold-'));
const appDir = path.join(workDir, 'cf-scaffold');
let deployOutput = '';
let worker: ChildProcess | undefined;
let workerLog = '';

/** The Node-only modules `check-worker-node-only.mjs` finds in a wrangler metafile, with their chains; '' when none. */
function nodeOnlyModules(config: string, metafile: string): string {
  try {
    execFileSync(process.execPath, [NODE_ONLY_CHECK, config, metafile], { cwd: appDir, stdio: 'pipe' });
    return '';
  } catch (error) {
    const { stdout = '', stderr = '' } = error as { stdout?: Buffer; stderr?: Buffer };
    return `${stdout}${stderr}` || String(error);
  }
}

async function mcpCall(
  method: string,
  params: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; sessionId: string | null; text: string }> {
  const res = await fetch(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(10000),
  });
  return { status: res.status, sessionId: res.headers.get('mcp-session-id'), text: await res.text() };
}

/** Build the app with the `frontmcp` it installed. */
function buildWorker(): void {
  execFileSync(path.join(appDir, 'node_modules', '.bin', 'frontmcp'), ['build', '--target', 'cloudflare'], {
    cwd: appDir,
    env: { ...process.env, FRONTMCP_LOG_LEVEL: 'error' },
    stdio: 'pipe',
  });
}

/** Start the built Worker with `wrangler dev`; resolves once it answers. */
async function startWorker(): Promise<void> {
  workerLog = '';
  const started = spawn(WRANGLER_BIN, ['dev', '--port', String(PORT), '--ip', '127.0.0.1'], {
    cwd: appDir,
    env: WRANGLER_ENV,
    detached: true,
    stdio: 'pipe',
  });
  worker = started;
  started.stdout.on('data', (data) => (workerLog += data.toString()));
  started.stderr.on('data', (data) => (workerLog += data.toString()));
  const deadline = Date.now() + 150000;
  while (Date.now() < deadline && started.exitCode === null) {
    try {
      if ((await fetch(`${BASE_URL}/healthz`, { signal: AbortSignal.timeout(1000) })).ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`the scaffold's Worker did not start. wrangler output:\n${workerLog.slice(-4000)}`);
}

/** Stop the Worker with the processes wrangler started, so that the next one gets its port. */
async function stopWorker(): Promise<void> {
  const running = worker;
  worker = undefined;
  if (!running?.pid || running.exitCode !== null) return;
  const stopped = once(running, 'exit');
  try {
    process.kill(-running.pid, 'SIGTERM');
  } catch {
    running.kill('SIGTERM');
  }
  await stopped;
}

const ADD = { name: 'add', arguments: { a: 2, b: 3 } };
const SUM = { status: 200, text: expect.stringContaining('"structuredContent":{"result":5}') };

/** A client that opens a session, as every one before protocol 2026-07-28 does, and calls the scaffold's tool in it. */
async function expectSessionToAnswer(protocolVersion: string): Promise<void> {
  const clientInfo = { name: 'cf-scaffold-e2e', version: '1.0.0' };
  const opened = await mcpCall('initialize', { protocolVersion, capabilities: {}, clientInfo });
  expect(opened).toMatchObject({ status: 200, sessionId: expect.any(String) });
  expect(opened.text).toContain(`"protocolVersion":"${protocolVersion}"`);

  const session = { 'mcp-session-id': opened.sessionId ?? '', 'mcp-protocol-version': protocolVersion };
  const called = await mcpCall('tools/call', ADD, session);
  expect(called).toMatchObject(SUM);
}

/** A client on protocol 2026-07-28, which has no session. */
async function expectCallToAnswer(): Promise<void> {
  const protocolVersion = '2026-07-28';
  const called = await mcpCall(
    'tools/call',
    {
      ...ADD,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': protocolVersion,
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
    { 'mcp-protocol-version': protocolVersion, 'mcp-method': 'tools/call', 'mcp-name': ADD.name },
  );
  expect(called).toMatchObject(SUM);
}

describe('a fresh --target cloudflare scaffold, installed outside the workspace (#1948)', () => {
  beforeAll(async () => {
    execFileSync(
      process.execPath,
      [FRONTMCP_BIN, 'create', 'cf-scaffold', '--yes', '--target', 'cloudflare', '--skills', 'none', '--no-cicd'],
      { cwd: workDir, stdio: 'pipe' },
    );
    execFileSync(process.execPath, [INSTALL_SCAFFOLD, appDir], { stdio: 'pipe' });
    buildWorker();
    try {
      deployOutput = execFileSync(
        WRANGLER_BIN,
        ['deploy', '--dry-run', '--outdir', 'wrangler-out', '--metafile', 'wrangler-out/meta.json'],
        {
          cwd: appDir,
          env: WRANGLER_ENV,
          encoding: 'utf8',
          stdio: 'pipe',
        },
      );
    } catch (error) {
      const { stdout = '', stderr = '' } = error as { stdout?: string; stderr?: string };
      deployOutput = `wrangler deploy --dry-run failed:\n${stdout}${stderr}`;
      return;
    }

    await startWorker();
  }, 360000);

  afterAll(async () => {
    await stopWorker();
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('installs without croner, an optional peer the scaffold does not need', () => {
    expect(fs.existsSync(path.join(appDir, 'node_modules', '@frontmcp', 'sdk'))).toBe(true);
    expect(fs.existsSync(path.join(appDir, 'node_modules', 'croner'))).toBe(false);
  });

  it('deploys: wrangler bundles the Worker', () => {
    expect(deployOutput.replace(/\x1b\[[\d;]*m/g, '')).toMatch(/Total Upload: [\d.]+ KiB \/ gzip: [\d.]+ KiB/);
  });

  it('bundles no Node-only module (#1623)', () => {
    expect(nodeOnlyModules('wrangler.toml', 'wrangler-out/meta.json')).toBe('');
  });

  it('bundles no Node-only module in a one-tool @frontmcp/edge Worker (#1623)', () => {
    // The footprint benchmark's edge Worker, with the scaffold's compatibility settings
    fs.copyFileSync(EDGE_WORKER, path.join(appDir, 'edge-worker.mjs'));
    const compatibility = fs
      .readFileSync(path.join(appDir, 'wrangler.toml'), 'utf8')
      .split('\n')
      .filter((line) => /^compatibility_(date|flags)\s*=/.test(line));
    fs.writeFileSync(
      path.join(appDir, 'wrangler.edge.toml'),
      ['name = "edge-worker"', 'main = "edge-worker.mjs"', ...compatibility, ''].join('\n'),
    );
    execFileSync(
      WRANGLER_BIN,
      [
        'deploy',
        '--dry-run',
        '--config',
        'wrangler.edge.toml',
        '--outdir',
        'edge-out',
        '--metafile',
        'edge-out/meta.json',
      ],
      { cwd: appDir, env: WRANGLER_ENV, stdio: 'pipe' },
    );
    expect(nodeOnlyModules('wrangler.edge.toml', 'edge-out/meta.json')).toBe('');
  });

  it.each(['2025-06-18', '2025-11-25'])('answers a client on %s in a session, just as it was created', (version) =>
    expectSessionToAnswer(version),
  );

  it('answers a client on 2026-07-28, just as it was created', () => expectCallToAnswer());

  it('answers with `notifications` switched on as its config says', async () => {
    await stopWorker();
    const configFile = path.join(appDir, 'frontmcp.config.ts');
    const config = fs.readFileSync(configFile, 'utf8');
    expect(config).toContain('add `notifications: {}`');
    fs.writeFileSync(configFile, config.replace('sessions: {} }', 'sessions: {}, notifications: {} }'));

    buildWorker();
    await startWorker();

    expect(fs.readFileSync(path.join(appDir, 'wrangler.toml'), 'utf8')).toContain('FRONTMCP_HUB');
    await expectSessionToAnswer('2025-11-25');
    await expectCallToAnswer();
  }, 240000);
});
