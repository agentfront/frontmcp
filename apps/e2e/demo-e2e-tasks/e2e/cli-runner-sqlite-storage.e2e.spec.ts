/**
 * `tasks.runner: 'cli'` with `tasks.storage: { type: 'sqlite' }`: a store the detached workers share, so the server
 * starts and takes task-augmented calls.
 */
import * as os from 'node:os';
import * as path from 'node:path';

import { expect, test } from '@frontmcp/testing';

const SQLITE_PATH = path.join(os.tmpdir(), `frontmcp-cli-runner-${process.pid}-${Date.now()}.sqlite`);

test.describe("tasks.runner: 'cli' on a tasks.storage SQLite store", () => {
  test.use({
    server: 'apps/e2e/demo-e2e-tasks/src/main-cli-runner-storage.ts',
    project: 'demo-e2e-tasks',
    publicMode: true,
    env: {
      TASKS_SQLITE_PATH: SQLITE_PATH,
      REDIS_URL: '',
      REDIS_HOST: '',
      UPSTASH_REDIS_REST_URL: '',
      UPSTASH_REDIS_REST_TOKEN: '',
    },
  });

  test('starts, and a task-augmented call creates a task', async ({ mcp }) => {
    const response = (await mcp.raw.request({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'slow-weather', arguments: { city: 'NYC', delayMs: 10 }, task: { ttl: 60_000 } },
    })) as { result?: { task?: { taskId?: string; status?: string } }; error?: unknown };

    expect(response.error).toBeUndefined();
    expect(response.result?.task?.taskId).toMatch(/.+/);
  });
});
