/**
 * Issue #646 — a `redis` option on a REST store without pub/sub (Vercel KV in 1.x, `provider: 'upstash'` in 2.0)
 * made scope startup crash with `TaskStoreNotSupportedError` even though the server never asked for tasks. Tasks
 * are skipped with a warning unless the config explicitly enabled them.
 */

import 'reflect-metadata';

import * as os from 'node:os';
import * as path from 'node:path';

import { App } from '../../common/decorators/app.decorator';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

interface ScopeWithTasks {
  tasks?: unknown;
  dispose(): Promise<void>;
}

const startedScopes: ScopeWithTasks[] = [];

function trackScopes(instance: { getScopes(): unknown[] }): ScopeWithTasks[] {
  const scopes = instance.getScopes() as unknown as ScopeWithTasks[];
  startedScopes.push(...scopes);
  return scopes;
}

describe("Scope task initialization with the redis option's Upstash store (#646)", () => {
  afterEach(async () => {
    await Promise.all(startedScopes.splice(0).map((scope) => scope.dispose()));
  });

  it('skips tasks instead of crashing when redis.provider is upstash', async () => {
    @App({ id: 'kv-tasks-default', name: 'kv-tasks-default' })
    class KvTasksDefaultApp {}

    const instance = await FrontMcpInstance.createForGraph({
      info: { name: 'kv-tasks-default', version: '0.0.0' },
      apps: [KvTasksDefaultApp],
      redis: { provider: 'upstash' },
    });

    const [scope] = trackScopes(instance);
    expect(scope).toBeDefined();
    expect(scope.tasks).toBeUndefined();
  });

  it('skips tasks when Upstash is the selected backend even if a top-level sqlite is configured', async () => {
    @App({ id: 'kv-tasks-sqlite', name: 'kv-tasks-sqlite' })
    class KvTasksSqliteApp {}

    const instance = await FrontMcpInstance.createForGraph({
      info: { name: 'kv-tasks-sqlite', version: '0.0.0' },
      apps: [KvTasksSqliteApp],
      redis: { provider: 'upstash' },
      sqlite: { path: path.join(os.tmpdir(), `kv-tasks-sqlite-${process.pid}.sqlite`) },
    });

    const [scope] = trackScopes(instance);
    expect(scope).toBeDefined();
    expect(scope.tasks).toBeUndefined();
  });

  it('keeps the error when tasks.enabled is explicitly true', async () => {
    @App({ id: 'kv-tasks-explicit', name: 'kv-tasks-explicit' })
    class KvTasksExplicitApp {}

    await expect(
      FrontMcpInstance.createForGraph({
        info: { name: 'kv-tasks-explicit', version: '0.0.0' },
        apps: [KvTasksExplicitApp],
        redis: { provider: 'upstash' },
        tasks: { enabled: true },
      }),
    ).rejects.toThrow(/Upstash store runs without pub\/sub/i);
  });

  it('refuses to start on redis.provider vercel-kv, naming BC2-052 and the Upstash provider', async () => {
    @App({ id: 'kv-removed', name: 'kv-removed' })
    class KvRemovedApp {}

    await expect(
      FrontMcpInstance.createForGraph({
        info: { name: 'kv-removed', version: '0.0.0' },
        apps: [KvRemovedApp],
        redis: { provider: 'vercel-kv' } as never,
      }),
    ).rejects.toThrow(/redis\.provider 'vercel-kv' is removed \(BC2-052\).*provider: 'upstash'/);
  });
});
