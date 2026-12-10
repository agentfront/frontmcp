/**
 * E2E: a fresh `frontmcp create --target cloudflare` app, installed outside the workspace from the packed packages
 * as a deploy installs it, builds with its own `frontmcp`, deploys and serves (#1948). Inside the monorepo every optional peer
 * (croner, ...) resolves from the workspace's node_modules, so a bundle that needs one passes the other Worker
 * e2e; here a missing optional peer fails `wrangler deploy`.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT_DIR = path.resolve(__dirname, '../../../..');
const FRONTMCP_BIN = path.join(ROOT_DIR, 'libs', 'cli', 'dist', 'src', 'core', 'cli.js');
const WRANGLER_BIN = path.join(ROOT_DIR, 'node_modules', '.bin', 'wrangler');
const INSTALL_SCAFFOLD = path.join(__dirname, 'helpers', 'install-scaffold.mjs');
const PORT = 8796;
const BASE_URL = `http://127.0.0.1:${PORT}`;
// Nx sets FORCE_COLOR, which wins over NO_COLOR
const WRANGLER_ENV = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1', NO_COLOR: '1', FORCE_COLOR: '0' };

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-cf-scaffold-'));
const appDir = path.join(workDir, 'cf-scaffold');
let deployOutput = '';
let worker: ChildProcess | undefined;
let workerLog = '';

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
      deployOutput = execFileSync(WRANGLER_BIN, ['deploy', '--dry-run', '--outdir', 'wrangler-out'], {
        cwd: appDir,
        env: WRANGLER_ENV,
        encoding: 'utf8',
        stdio: 'pipe',
      });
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
