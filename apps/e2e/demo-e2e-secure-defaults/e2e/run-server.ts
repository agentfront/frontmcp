import { spawn } from 'node:child_process';

const SERVER = 'apps/e2e/demo-e2e-secure-defaults/src/main.ts';
const STARTED = '__FRONTMCP_BOOTSTRAP_COMPLETE__';

interface ServerRun {
  started: boolean;
  output: string;
}

/** Start the server until it serves (and `listenMs` longer) or exits, and return what it printed. */
export function runServer(env: Record<string, string>, listenMs = 0): Promise<ServerRun> {
  return new Promise((resolve, reject) => {
    // Not through npx: on Linux it does not pass the signal on, and the server would outlive the test
    const child = spawn(process.execPath, ['--import', 'tsx', SERVER], {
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
        setTimeout(() => child.kill('SIGTERM'), listenMs);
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
