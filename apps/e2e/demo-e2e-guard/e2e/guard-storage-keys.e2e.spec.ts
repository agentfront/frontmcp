/**
 * E2E Tests for Guard — throttle.storage keys it does not read
 *
 * `throttle.storage: { provider: 'redis', host }` is the top-level `redis` shape, none of whose keys the storage
 * factory reads. By default the server starts on the storage it auto-detects (memory, with no REDIS_URL) and says
 * so once; with `future.strictThrottleStorage` it refuses to start.
 */
import { spawn } from 'node:child_process';

import { expect, test } from '@frontmcp/testing';

const ENTRY = 'apps/e2e/demo-e2e-guard/src/main-storage-keys.ts';
const NOTICE = 'throttle.storage has keys it does not read (provider, host)';
// No Redis to auto-detect: the storage is memory.
const NO_REDIS = { REDIS_URL: '', REDIS_HOST: '' };

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

test.describe('Guard throttle.storage keys — default', () => {
  test.use({
    server: ENTRY,
    project: 'demo-e2e-guard',
    publicMode: true,
    env: NO_REDIS,
  });

  test('starts, enforces limits on memory, and names the keys and the option once', async ({ mcp, server }) => {
    for (let i = 0; i < 3; i++) {
      expect(await mcp.tools.call('rate-limited', { message: `req-${i}` })).toBeSuccessful();
    }
    expect(await mcp.tools.call('rate-limited', { message: 'over-limit' })).toBeError();

    const logs = server.getLogs().join('');
    expect(occurrences(logs, NOTICE)).toBe(1);
    expect(logs).toContain('future: { strictThrottleStorage: true }');
  });
});

// Started by hand: the fixture would wait for a server that never answers.
describe('Guard throttle.storage keys — future.strictThrottleStorage', () => {
  it('refuses to start, naming the keys', async () => {
    const output = await new Promise<{ code: number | null; text: string }>((resolve, reject) => {
      const child = spawn('npx', ['tsx', ENTRY], {
        cwd: process.cwd(),
        env: { ...process.env, ...NO_REDIS, PORT: '0', STRICT_THROTTLE_STORAGE: 'true' },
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
    expect(output.text).toContain(NOTICE);
  }, 60_000);
});
