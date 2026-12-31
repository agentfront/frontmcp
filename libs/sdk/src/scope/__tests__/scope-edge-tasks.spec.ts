/**
 * Issue #538 — background tasks were opt-OUT, so a server that never declared
 * a task still ran `createTaskStore()` during scope initialization. On an edge
 * runtime that call refuses any non-distributed store and throws, and because
 * scope init runs per request, a default `frontmcp create --target cloudflare`
 * worker answered HTTP 500 to every request — `/healthz` included.
 */

import 'reflect-metadata';

import { setWorkerBindings } from '@frontmcp/utils';

import { createTestWorkerBindings } from '../../__test-utils__/helpers/cloudflare-stores.helpers';
import { type BackgroundRunHost } from '../../background-run/background-run.types';
import { type FrontMcpConfigInput } from '../../common';
import { App } from '../../common/decorators/app.decorator';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

// The first case starts a server whose code is not compiled yet
jest.setTimeout(30_000);

interface ScopeWithTasks {
  tasks?: unknown;
  dispose(): Promise<void>;
}

/** Scopes started by a test, disposed in afterEach so no cleanup timer leaks. */
const startedScopes: ScopeWithTasks[] = [];

function trackScopes(instance: { getScopes(): unknown[] }): ScopeWithTasks[] {
  const scopes = instance.getScopes() as unknown as ScopeWithTasks[];
  startedScopes.push(...scopes);
  return scopes;
}

/**
 * `isEdgeRuntime()` returns true as soon as `EdgeRuntime` is a global, which is
 * the cheapest way to put a unit test on the Workers code path.
 */
function withEdgeRuntime<T>(run: () => Promise<T>): Promise<T> {
  const globals = globalThis as Record<string, unknown>;
  const had = 'EdgeRuntime' in globals;
  const previous = globals['EdgeRuntime'];
  globals['EdgeRuntime'] = 'test';
  return run().finally(() => {
    if (had) globals['EdgeRuntime'] = previous;
    else delete globals['EdgeRuntime'];
  });
}

describe('Scope task initialization on an edge runtime (#538)', () => {
  afterEach(async () => {
    // A built scope's ProviderRegistry holds a session-cleanup interval.
    await Promise.all(startedScopes.splice(0).map((scope) => scope.dispose()));
  });

  it('serves without tasks when none were configured, instead of failing the whole scope', async () => {
    @App({ id: 'edge-tasks-default', name: 'edge-tasks-default' })
    class EdgeTasksDefaultApp {}

    const instance = await withEdgeRuntime(() =>
      FrontMcpInstance.createForGraph({
        info: { name: 'edge-tasks-default', version: '0.0.0' },
        apps: [EdgeTasksDefaultApp],
      }),
    );

    const [scope] = trackScopes(instance);
    expect(scope).toBeDefined();
    expect(scope.tasks).toBeUndefined();
  });

  describe('with background runs', () => {
    const secretBefore = process.env['MCP_SESSION_SECRET'];
    const host: BackgroundRunHost = {
      assertReady: () => undefined,
      handOver: async () => undefined,
      lookAgain: async () => undefined,
    };

    @App({ id: 'edge-tasks', name: 'edge-tasks' })
    class EdgeTasksApp {}

    const startOnEdge = async (tasks: FrontMcpConfigInput['tasks'], backgroundRuns?: BackgroundRunHost) => {
      const config = { info: { name: 'edge-tasks', version: '0.0.0' }, apps: [EdgeTasksApp], tasks };
      const instance = await withEdgeRuntime(() => FrontMcpInstance.createForGraph(config, { backgroundRuns }));
      return trackScopes(instance)[0];
    };

    beforeEach(() => {
      process.env['MCP_SESSION_SECRET'] = 'scope-edge-tasks-spec-secret-0123456789';
      setWorkerBindings(createTestWorkerBindings());
    });

    afterEach(() => {
      setWorkerBindings({});
      if (secretBefore === undefined) delete process.env['MCP_SESSION_SECRET'];
      else process.env['MCP_SESSION_SECRET'] = secretBefore;
    });

    it('refuses to start without a store that its isolates share', async () => {
      const start = startOnEdge({ enabled: true }, host);

      await expect(start).rejects.toMatchObject({ code: 'BACKGROUND_RUNS_UNAVAILABLE' });
      await expect(start).rejects.toThrow('Set `tasks.storage` or `jobs.store`, or both');
    });

    it.each([
      ['tasks.enabled: true', { enabled: true, storage: { type: 'cloudflare-d1' } }],
      ['tasks.strict: true', { strict: true, storage: { type: 'cloudflare-d1' } }],
    ] as const)('refuses %s where nothing runs the tasks, and names what to add', async (_, tasks) => {
      const start = startOnEdge(tasks);

      await expect(start).rejects.toMatchObject({ code: 'BACKGROUND_RUNS_UNAVAILABLE' });
      await expect(start).rejects.toThrow('Add `runs: {}` to the cloudflare entry of `deployments`');
    });

    it.each([
      ["{ type: 'auto' }", { storage: { type: 'auto' } }],
      ["{ type: 'auto' } and tasks.enabled: true", { enabled: true, storage: { type: 'auto' } }],
      ['{}', { enabled: true, storage: {} }],
    ] as const)('refuses tasks.storage: %s that only this isolate has', async (_, tasks) => {
      const start = startOnEdge(tasks as FrontMcpConfigInput['tasks'], host);

      await expect(start).rejects.toMatchObject({ code: 'BACKGROUND_RUNS_UNAVAILABLE' });
      await expect(start).rejects.toThrow("the task store resolved to 'memory'");
    });

    it('serves without tasks beside background jobs, also where the runtime is not seen as an edge one', async () => {
      const jobs = { enabled: true, store: { type: 'cloudflare-d1' as const } };
      const config = { info: { name: 'edge-jobs', version: '0.0.0' }, apps: [EdgeTasksApp], jobs };

      const [scope] = trackScopes(await FrontMcpInstance.createForGraph(config, { backgroundRuns: host }));

      expect(scope.tasks).toBeUndefined();
    });

    it('serves without tasks, which a store alone does not ask for', async () => {
      expect((await startOnEdge({ storage: { type: 'cloudflare-d1' } })).tasks).toBeUndefined();
    });

    it.each(['cloudflare-d1', 'cloudflare-durable-object'] as const)(
      'has tasks once they have a place to run and a store of type %s',
      async (type) => {
        expect((await startOnEdge({ storage: { type } }, host)).tasks).toMatchObject({
          runner: { kind: 'durable-object' },
        });
      },
    );
  });

  it('refuses tasks.store: false beside tasks.storage', async () => {
    @App({ id: 'tasks-store-false', name: 'tasks-store-false' })
    class TasksStoreFalseApp {}

    await expect(
      FrontMcpInstance.createForGraph({
        info: { name: 'tasks-store-false', version: '0.0.0' },
        apps: [TasksStoreFalseApp],
        tasks: { store: false, storage: { type: 'cloudflare-d1' } },
      }),
    ).rejects.toThrow(
      'tasks.store: false keeps tasks in memory, so it takes no tasks.redis, tasks.sqlite or tasks.storage',
    );
  });

  it('leaves tasks enabled on a long-lived Node process', async () => {
    @App({ id: 'node-tasks-default', name: 'node-tasks-default' })
    class NodeTasksDefaultApp {}

    const instance = await FrontMcpInstance.createForGraph({
      info: { name: 'node-tasks-default', version: '0.0.0' },
      apps: [NodeTasksDefaultApp],
    });

    const [scope] = trackScopes(instance);
    expect(scope.tasks).toBeDefined();
  });
});
