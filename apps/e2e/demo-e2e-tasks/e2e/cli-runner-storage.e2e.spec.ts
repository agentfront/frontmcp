/**
 * `tasks.runner: 'cli'` with `tasks.storage: { type: 'auto' }` and no Redis to find: the store resolves to memory, which
 * the detached workers cannot read, so the server refuses to start instead of failing every task at runtime.
 */
import { spawn } from 'node:child_process';

const ENTRY = 'apps/e2e/demo-e2e-tasks/src/main-cli-runner-storage.ts';
const NO_REDIS = { REDIS_URL: '', REDIS_HOST: '', UPSTASH_REDIS_REST_URL: '', UPSTASH_REDIS_REST_TOKEN: '' };

describe("tasks.runner: 'cli' on a store that resolves to memory", () => {
  it('refuses to start, saying the runner needs a persistent backend', async () => {
    const output = await new Promise<{ code: number | null; text: string }>((resolve, reject) => {
      const child = spawn('npx', ['tsx', ENTRY], {
        cwd: process.cwd(),
        env: { ...process.env, ...NO_REDIS, PORT: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let text = '';
      child.stdout.on('data', (chunk: Buffer) => (text += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (text += chunk.toString()));
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`the server did not exit:\n${text}`));
      }, 45_000);
      child.on('exit', (code) => {
        clearTimeout(timer);
        resolve({ code, text });
      });
    });

    expect(output.code).not.toBe(0);
    expect(output.text).toContain('runner: "cli" requires a persistent backend');
  }, 60_000);
});
