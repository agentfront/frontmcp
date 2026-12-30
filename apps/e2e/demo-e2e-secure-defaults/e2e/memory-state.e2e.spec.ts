/**
 * E2E: a production server lists the state it keeps in memory once at startup (#1624). `storage: { memory:
 * 'acknowledged' }` silences the list, `'error'` refuses to start with it, and a development server says nothing.
 * Started by hand, to read what the server prints before it serves.
 */
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SERVER = 'apps/e2e/demo-e2e-secure-defaults/src/main.ts';
const PRODUCTION = { NODE_ENV: 'production', MCP_SESSION_SECRET: 'secure-defaults-e2e-session-secret-0123456789' };
const STARTED = '__FRONTMCP_BOOTSTRAP_COMPLETE__';
const WARNING = 'This production server keeps this state in memory, so it is lost on restart';

interface ServerRun {
  started: boolean;
  exitCode: number | null;
  output: string;
}

function runServer(env: Record<string, string>): Promise<ServerRun> {
  return new Promise((resolve, reject) => {
    const child = spawn('npx', ['tsx', SERVER], {
      cwd: process.cwd(),
      env: { ...process.env, ...env, PORT: '0', FRONTMCP_DEV_BOOTSTRAP_SENTINEL: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let started = false;
    const collect = (chunk: Buffer) => {
      output += chunk.toString();
      if (!started && output.includes(STARTED)) {
        started = true;
        child.kill('SIGTERM');
      }
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`the server neither started nor exited:\n${output}`));
    }, 45_000);
    child.on('exit', (exitCode) => {
      clearTimeout(timer);
      resolve({ started, exitCode, output });
    });
  });
}

function occurrences(text: string, part: string): number {
  return text.split(part).length - 1;
}

describe('the state a production server keeps in memory', () => {
  it('is listed once at startup, each store with the option that moves it', async () => {
    const run = await runServer(PRODUCTION);

    expect(run.started).toBe(true);
    expect(occurrences(run.output, WARNING)).toBe(1);
    expect(run.output).toContain('- sessions (set redis, or transport.persistence)');
    expect(run.output).toContain('- rate-limit counts (set throttle.storage)');
    expect(run.output).toContain("storage: { memory: 'acknowledged' }");
  }, 60_000);

  it("is not listed with storage: { memory: 'acknowledged' }", async () => {
    const run = await runServer({ ...PRODUCTION, STORAGE_MEMORY: 'acknowledged' });

    expect(run.started).toBe(true);
    expect(run.output).not.toContain(WARNING);
    expect(run.output).not.toContain('in-memory storage');
  }, 60_000);

  it("refuses to start with storage: { memory: 'error' }, with the same list", async () => {
    const run = await runServer({ ...PRODUCTION, STORAGE_MEMORY: 'error' });

    expect(run.started).toBe(false);
    expect(run.exitCode).not.toBe(0);
    expect(run.output).toContain('IN_MEMORY_STATE');
    expect(run.output).toContain('- sessions (set redis, or transport.persistence)');
  }, 60_000);

  it("lists the plugins' memory stores", async () => {
    const run = await runServer({ ...PRODUCTION, PLUGIN_STORES: 'true' });

    expect(run.started).toBe(true);
    expect(run.output).toContain("- ApprovalPlugin approvals (set ApprovalPlugin storage: { type: 'redis' })");
    expect(run.output).toContain(
      "- ResultHandlesPlugin folded answers (set ResultHandlesPlugin storage: { type: 'redis' })",
    );
  }, 60_000);

  it("refuses to start on a Unix socket with storage: { memory: 'error' }", async () => {
    const socket = join(tmpdir(), `frontmcp-memory-state-${process.pid}.sock`);
    const run = await runServer({ ...PRODUCTION, STORAGE_MEMORY: 'error', FRONTMCP_DAEMON_SOCKET: socket });

    expect(run.exitCode).not.toBe(0);
    expect(run.output).toContain('IN_MEMORY_STATE');
    expect(run.output).toContain('- sessions (set redis, or transport.persistence)');
  }, 60_000);

  it('is not listed by a development server', async () => {
    const run = await runServer({ NODE_ENV: 'development' });

    expect(run.started).toBe(true);
    expect(run.output).not.toContain('keeps this state in memory');
  }, 60_000);
});
