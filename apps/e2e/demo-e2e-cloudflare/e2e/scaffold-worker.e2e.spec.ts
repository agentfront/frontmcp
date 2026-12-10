/**
 * E2E: a fresh `frontmcp create --target cloudflare` app, installed outside the workspace from the packed packages
 * as a deploy installs it, builds with its own `frontmcp`, deploys and serves (#1948). Inside the monorepo every optional peer
 * (croner, ...) resolves from the workspace's node_modules, so a bundle that needs one passes the other Worker
 * e2e; here a missing optional peer fails `wrangler deploy`. Its bundle and a one-tool `@frontmcp/edge` Worker's hold no
 * Node-only module (#1623).
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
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

async function mcpCall(id: number, method: string, params: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    signal: AbortSignal.timeout(10000),
  });
  return res.text();
}

describe('a fresh --target cloudflare scaffold, installed outside the workspace (#1948)', () => {
  beforeAll(async () => {
    execFileSync(
      process.execPath,
      [FRONTMCP_BIN, 'create', 'cf-scaffold', '--yes', '--target', 'cloudflare', '--skills', 'none', '--no-cicd'],
      { cwd: workDir, stdio: 'pipe' },
    );
    execFileSync(process.execPath, [INSTALL_SCAFFOLD, appDir], { stdio: 'pipe' });
    execFileSync(path.join(appDir, 'node_modules', '.bin', 'frontmcp'), ['build', '--target', 'cloudflare'], {
      cwd: appDir,
      env: { ...process.env, FRONTMCP_LOG_LEVEL: 'error' },
      stdio: 'pipe',
    });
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

    worker = spawn(WRANGLER_BIN, ['dev', '--port', String(PORT), '--ip', '127.0.0.1'], {
      cwd: appDir,
      env: WRANGLER_ENV,
      detached: true,
      stdio: 'pipe',
    });
    worker.stdout?.on('data', (data) => (workerLog += data.toString()));
    worker.stderr?.on('data', (data) => (workerLog += data.toString()));
    const deadline = Date.now() + 150000;
    while (Date.now() < deadline && worker.exitCode === null) {
      try {
        if ((await fetch(`${BASE_URL}/healthz`, { signal: AbortSignal.timeout(1000) })).ok) return;
      } catch {
        // not up yet
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`the scaffold's Worker did not start. wrangler output:\n${workerLog.slice(-4000)}`);
  }, 360000);

  afterAll(() => {
    if (worker?.pid) {
      try {
        process.kill(-worker.pid, 'SIGTERM');
      } catch {
        worker.kill('SIGTERM');
      }
    }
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

  it("answers the scaffold's add tool", async () => {
    await mcpCall(1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'cf-scaffold-e2e', version: '1.0.0' },
    });
    const reply = await mcpCall(2, 'tools/call', { name: 'add', arguments: { a: 2, b: 3 } });
    expect(reply).toContain('"id":2');
    expect(reply).not.toContain('"isError":true');
    expect(reply).toMatch(/\b5\b/);
  });
});
