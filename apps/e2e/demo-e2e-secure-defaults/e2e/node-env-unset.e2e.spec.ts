/**
 * E2E: development is NODE_ENV `development` or `test`, or FRONTMCP_DEV=1; a server with NODE_ENV unset runs as in
 * production. Without MCP_SESSION_SECRET it refuses to start while its fallback is the session pipeline, and starts
 * when every client is served on MCP 2026-07-28 (stateless), which needs no session secret.
 * Started by hand, to read what the server prints before it serves.
 */
import { spawn } from 'node:child_process';

const SERVER = 'apps/e2e/demo-e2e-secure-defaults/src/main.ts';
const STARTED = '__FRONTMCP_BOOTSTRAP_COMPLETE__';

function runServer(env: Record<string, string>): Promise<{ started: boolean; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('npx', ['tsx', SERVER], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: '',
        FRONTMCP_DEV: '',
        MCP_SESSION_SECRET: '',
        ...env,
        PORT: '0',
        FRONTMCP_DEV_BOOTSTRAP_SENTINEL: '1',
      },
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
    child.on('exit', () => {
      clearTimeout(timer);
      resolve({ started, output });
    });
  });
}

describe('a server with NODE_ENV unset and no MCP_SESSION_SECRET', () => {
  it('refuses to start while clients before MCP 2026-07-28 need a session', async () => {
    const run = await runServer({});

    expect(run.started).toBe(false);
    expect(run.output).toContain('SESSION_SECRET_REQUIRED');
  }, 60_000);

  it('starts when it serves MCP 2026-07-28 to every client that names no revision', async () => {
    const run = await runServer({ STATELESS_ONLY: 'true' });

    expect(run.started).toBe(true);
  }, 60_000);

  it('refuses to start in a distributed deployment, in development too', async () => {
    const run = await runServer({ FRONTMCP_DEV: '1', FRONTMCP_DEPLOYMENT_MODE: 'distributed' });

    expect(run.started).toBe(false);
    expect(run.output).toContain('SESSION_SECRET_REQUIRED');
  }, 60_000);

  it('starts in development with FRONTMCP_DEV=1', async () => {
    const run = await runServer({ FRONTMCP_DEV: '1' });

    expect(run.started).toBe(true);
  }, 60_000);
});
