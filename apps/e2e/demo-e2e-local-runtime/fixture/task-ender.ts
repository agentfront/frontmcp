/** Complete the task `TASK_ID` of the session `SESSION_ID` in the SQLite file `DB_PATH`, kept until `EXPIRES_AT`. */
import { SqliteTaskStore } from '@frontmcp/storage-sqlite';

import { report, requiredEnv, runWorker } from './worker-protocol';

export interface TaskEnderResult {
  status: string | undefined;
}

runWorker(async () => {
  const store = new SqliteTaskStore({ path: requiredEnv('DB_PATH'), ttlCleanupIntervalMs: 0 });
  const ended = await store.update(requiredEnv('TASK_ID'), requiredEnv('SESSION_ID'), {
    status: 'completed',
    outcome: { kind: 'ok', data: 'done' },
    expiresAt: Number(requiredEnv('EXPIRES_AT')),
  });
  await store.destroy();
  report({ status: ended?.status } satisfies TaskEnderResult);
});
