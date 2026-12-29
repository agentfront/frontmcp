import { isSessionSecretConfigured, SessionSecretRequiredError } from '@frontmcp/auth/schemas';

import { type BackgroundRunHost } from '../../background-run/background-run.types';
import { FrontMcpContextStorage } from '../../context';
import { BackgroundRunsUnavailableError } from '../../errors/background-run.errors';
import { type Scope } from '../../scope';
import { isCloudflareStorage } from '../../storage/cloudflare-storage';
import type { TaskStore, TaskStoreResult } from '../store';
import type { TaskRecord } from '../task.types';
import { DurableObjectTaskRunner } from './durable-object-task-runner';
import type { TaskRunner } from './task-runner.types';

/** The task stores that the server which takes a call shares with the place that runs its task. */
const SHARED_TASK_STORES: ReadonlySet<string | undefined> = new Set([
  'redis',
  'upstash',
  'cloudflare-d1',
  'cloudflare-durable-object',
]);

/** The tasks of a server that hands them over to `BackgroundRunHost`. */
export interface HandedOverTasks {
  /** @throws BackgroundRunsUnavailableError when `store`, as `type` names what it resolved to, is not shared */
  runnerOf(store: TaskStore, type: TaskStoreResult['type'] | undefined): TaskRunner;
  onChange(record: TaskRecord): void;
}

/**
 * Checks what the config asks of background runs on an edge runtime, where nothing goes on after an answer, or with a
 * host that takes the runs. Throws, naming the setting, when they could not run; undefined without a host.
 */
export function handedOverTasksOf(
  scope: Scope,
  host: BackgroundRunHost | undefined,
  hasSharedTaskStore: boolean,
): HandedOverTasks | undefined {
  const { info, jobs, tasks } = scope.metadata;
  if (!host) {
    if (tasks?.enabled === true || (tasks?.strict && hasSharedTaskStore && tasks.enabled !== false)) {
      throw new BackgroundRunsUnavailableError(
        'The config asks for background tasks (`tasks.enabled: true` or `tasks.strict: true`), and nothing runs them ' +
          'on this edge runtime after the answer of their call.',
      );
    }
    logWithoutTasks(scope);
    return undefined;
  }
  assertReady(host);
  const sharesJobs = isCloudflareStorage((jobs?.store as { type?: string } | undefined)?.type);
  if (!hasSharedTaskStore && !sharesJobs) {
    throw new BackgroundRunsUnavailableError(
      'Background runs are on (`runs`), and the server has no store that its isolates and Durable Objects share.',
      "Set `tasks.storage` or `jobs.store`, or both, to { type: 'cloudflare-d1' } or " +
        "{ type: 'cloudflare-durable-object' }; or remove `runs`.",
    );
  }
  if (!hasSharedTaskStore && tasks?.enabled !== true) logWithoutTasks(scope);
  return {
    runnerOf: (store, type) => {
      if (!SHARED_TASK_STORES.has(type)) {
        throw new BackgroundRunsUnavailableError(
          `Background runs are on (\`runs\`), and the task store resolved to '${type}', which only this isolate has.`,
          "Set `tasks.storage` to { type: 'cloudflare-d1' } or { type: 'cloudflare-durable-object' }.",
        );
      }
      return new DurableObjectTaskRunner({
        host,
        server: info.name,
        scopeId: scope.id,
        store,
        currentContext: () => scope.providers.get(FrontMcpContextStorage).getStore(),
        logger: scope.logger,
      });
    },
    onChange: ({ taskId, sessionId, status }) =>
      host.changed?.({ kind: 'task', runId: taskId, owner: sessionId, state: status }),
  };
}

function assertReady(host: BackgroundRunHost): void {
  host.assertReady();
  if (isSessionSecretConfigured()) return;
  throw new SessionSecretRequiredError(
    'background runs, whose caller is sealed until the run starts: set MCP_SESSION_SECRET (openssl rand -hex 32), ' +
      'also for a local `wrangler dev`',
  );
}

function logWithoutTasks(scope: Scope): void {
  scope.logger.info(
    '[tasks] Serving without background tasks: on an edge runtime they need a place to run after the answer of ' +
      'their call (`runs` of a Cloudflare Worker) and a store that its isolates share (`tasks.storage`). ' +
      'A tool runs in its call instead.',
  );
}
