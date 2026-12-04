/**
 * E2E Tests for Guard — throttle.storage keys it does not read
 *
 * `throttle.storage: { provider: 'redis', host }` is the top-level `redis` shape, none of whose keys the storage
 * factory reads: the server refuses to start, naming the keys (BC2-016). The StorageConfig shape starts it.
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

test.describe('Guard throttle.storage keys — the StorageConfig shape', () => {
  test.use({
    server: ENTRY,
    project: 'demo-e2e-guard',
    publicMode: true,
    env: { ...NO_REDIS, THROTTLE_STORAGE_SHAPE: 'config' },
  });

  test('starts, enforces limits on memory, and says nothing about the keys', async ({ mcp, server }) => {
    for (let i = 0; i < 3; i++) {
      expect(await mcp.tools.call('rate-limited', { message: `req-${i}` })).toBeSuccessful();
    }
    expect(await mcp.tools.call('rate-limited', { message: 'over-limit' })).toBeError();

    expect(occurrences(server.getLogs().join(''), 'keys it does not read')).toBe(0);
  });
});

// Started by hand: the fixture would wait for a server that never answers.
describe('Guard throttle.storage keys — keys it does not read', () => {
  it('refuses to start, naming the keys', async () => {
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
    expect(output.text).toContain(NOTICE);
  }, 60_000);
});
