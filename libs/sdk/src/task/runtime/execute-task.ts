/**
 * Task-worker entrypoint.
 *
 * Called by the `__run-task <taskId>` CLI subcommand. Loads the user's
 * FrontMCP config, boots a minimal scope (no HTTP transport), looks up the
 * pending task record, runs the tool through the same flow pipeline the
 * Node server would, and exits.
 *
 * The FRONTMCP_RUN_TASK_ID environment variable is set by the parent's
 * `CliTaskRunner` so this module (and `scope.instance.ts`) can detect it is
 * being invoked as a worker rather than as a long-lived server.
 *
 * @module task/runtime/execute-task
 */

import { getHostname } from '@frontmcp/utils';

import { frontMcpMetadataSchema, type FrontMcpConfigInput, type FrontMcpLogger } from '../../common';
import { MCP_ERROR_CODES } from '../../errors/mcp.error';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { FileLogTransportInstance } from '../../logger/instances/instance.file-logger';
import type { Scope } from '../../scope/scope.instance';
import { RUN_TASK_LIMITS_ENV_VAR } from '../helpers/cli-task-runner';
import { HEARTBEAT_MS, keepRunning } from '../helpers/task-keeping';
import { TaskNotifier } from '../helpers/task-notifier';
import { markAdmittedTaskRun } from '../helpers/task-run-context';
import { runTaskInBackground } from '../helpers/task-runner';
import { sessionOfTaskOwner } from '../task-owner';
import { isTerminal } from '../task.types';
import { TASK_WORKER_LIMITS_FLAG, TASK_WORKER_MODE_FLAG } from './execute-task-flag';

/**
 * Boot the user's FrontMCP config in task-worker mode and run a single task
 * to completion. Returns the exit code the worker should use.
 */
export async function executeTaskWorker(options: FrontMcpConfigInput, taskId: string): Promise<number> {
  // Parse config: no HTTP, file logger only, worker-mode flag so scope.instance
  // enables the task store even though the process is short-lived.
  const holdsLimits = process.env[RUN_TASK_LIMITS_ENV_VAR] === '1';
  const parsedConfig = frontMcpMetadataSchema.parse({
    ...options,
    http: undefined,
    // The server counted the task's own call and its request. The calls the tool makes are held to the limits here, in
    // memory: this process knows the owner of the task, not the user or the IP a shared count may be kept by.
    ...(holdsLimits && {
      throttle: { ...options.throttle, enabled: true, global: undefined, storage: { type: 'memory' } },
    }),
  });
  (parsedConfig as Record<string, unknown>)[TASK_WORKER_MODE_FLAG] = true;
  // Also mark __cliMode so non-essential registries (UI compilation etc.) are skipped.
  (parsedConfig as Record<string, unknown>)['__cliMode'] = true;
  (parsedConfig as Record<string, unknown>)[TASK_WORKER_LIMITS_FLAG] = holdsLimits;

  if (parsedConfig.logging) {
    parsedConfig.logging.enableConsole = false;
    const transports = parsedConfig.logging.transports ?? [];
    if (!transports.includes(FileLogTransportInstance)) transports.push(FileLogTransportInstance);
    parsedConfig.logging.transports = transports;
  } else {
    (parsedConfig as Record<string, unknown>)['logging'] = {
      enableConsole: false,
      transports: [FileLogTransportInstance],
    };
  }

  const instance = new FrontMcpInstance(parsedConfig);
  await instance.ready;

  // Every scope writes its tasks to the same backend, so the primary scope's store finds the record;
  // the task then runs through the scope that created it (see `TaskRecord.scopeId`).
  const primary = instance.getPrimaryScope() as Scope | undefined;
  if (!primary) return fatal('no scope initialized in task worker', instance);
  const logger = primary.logger.child('task-worker');
  const scopes = instance.getScopes() as Scope[];

  const store = primary.taskStore;
  if (!store || !primary.tasks) {
    return fatal(
      'task worker booted without a task store — did you forget `tasks.sqlite` in config?',
      instance,
      logger,
    );
  }

  // We don't know the sessionId until we read the record. SqliteTaskStore.get
  // requires sessionId; look up by scanning a session-agnostic path. Simplest
  // is a small helper on the store — but to stay within the public interface,
  // fall through by reading the raw SQLite if exposed, otherwise fail loudly.
  const anyStore = store as unknown as {
    getByIdAnySession?: (taskId: string) => Promise<{ sessionId: string } | null>;
    getDatabase?: () => unknown;
  };
  let sessionId: string | undefined;
  if (typeof anyStore.getDatabase === 'function') {
    // SqliteTaskStore exposes the raw DB — run a direct session lookup.
    const db = anyStore.getDatabase() as {
      prepare: (sql: string) => { get: (...args: unknown[]) => unknown };
    };
    const row = db.prepare('SELECT session_id FROM mcp_tasks WHERE task_id = ?').get(taskId) as
      { session_id: string } | undefined;
    sessionId = row?.session_id;
  }
  if (!sessionId) {
    logger.warn('task worker: task record not found', { taskId });
    await shutdownScopeResources(scopes);
    return 0; // nothing to do; exit cleanly
  }

  const record = await store.get(taskId, sessionId);
  if (!record) {
    logger.warn('task worker: task record missing after session resolution', { taskId });
    await shutdownScopeResources(scopes);
    return 0;
  }
  if (isTerminal(record.status)) {
    logger.info('task worker: record already terminal, nothing to do', {
      taskId,
      status: record.status,
    });
    await shutdownScopeResources(scopes);
    return 0;
  }

  // A record without a scope was written by an earlier release, which ran every task through one scope.
  const scope = record.scopeId === undefined ? primary : scopes.find((candidate) => candidate.id === record.scopeId);
  const registry = scope?.tasks;
  const failTask = async (message: string): Promise<number> => {
    const failed = await store.update(taskId, sessionId, {
      status: 'failed',
      statusMessage: message,
      outcome: { kind: 'error', error: { code: MCP_ERROR_CODES.INTERNAL_ERROR, message } },
    });
    if (failed) await store.publishTerminal(failed).catch(() => undefined);
    await shutdownScopeResources(scopes);
    return 1;
  };
  if (!scope || !scope.taskStore || !registry) {
    // Never fall back to another scope: it may hold a different tool under the same name.
    logger.error('task worker: the scope that created the task is not on this server', {
      taskId,
      scopeId: record.scopeId,
    });
    return failTask('The server no longer has the app that created this task.');
  }
  // The calls of the tool are held to the skills that were active when the task was created, or to none
  if (record.skillSession && !scope.skillSession) {
    logger.error('task worker: a skill is active in the session, and this server has no skills', { taskId });
    return failTask('The server no longer has the skills that are active in the session of this task.');
  }
  try {
    await scope.skillSession?.importSession(sessionId, record.skillSession ?? '');
  } catch (error) {
    logger.error('task worker: the skills of the task cannot be read', { taskId, error });
    return failTask('The server cannot tell which skills were active when this task was created.');
  }
  const taskStore = scope.taskStore;

  // Persist the worker's own PID so `tasks/cancel` from any process knows
  // which OS process to signal.
  await taskStore.update(taskId, sessionId, {
    executor: {
      host: 'cli',
      pid: process.pid,
      spawnedAt: new Date().toISOString(),
      hostname: getHostname(),
    },
    ...keepRunning(record),
  });
  // The task is kept past its ttl while this process runs it
  const heartbeat = setInterval(() => {
    const kept = keepRunning(record);
    if (!kept) return;
    taskStore
      .update(taskId, sessionId, kept, { ifStatus: ['working'] })
      .catch((error: unknown) => logger.warn('task worker: could not keep the task', { taskId, error: String(error) }));
  }, HEARTBEAT_MS);
  heartbeat.unref();

  // Wire SIGTERM → AbortController. The in-process TaskRegistry tracks the
  // controller; when the parent sends SIGTERM, we trigger `abort()` on the
  // registry entry so `ToolContext.signal` fires for the running tool.
  const onSignal = () => registry.abort(taskId, 'SIGTERM');
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  const notifier = new TaskNotifier(scope.notifications, logger);

  // On the surface of the call that created the task, as the in-process runner runs it.
  const ctx = {
    authInfo: { sessionId: sessionOfTaskOwner(sessionId) },
    ...(record.surface !== undefined && { surface: record.surface }),
  };
  markAdmittedTaskRun(ctx);

  try {
    await runTaskInBackground({
      record,
      cleanedRequestParams: record.request.params,
      ctx,
      scope: scope as unknown as Parameters<typeof runTaskInBackground>[0]['scope'],
      store: taskStore,
      registry,
      notifier,
      logger,
    });
    return 0;
  } catch (err) {
    logger.error('task worker: runner threw', {
      taskId,
      error: err instanceof Error ? err.message : String(err),
    });
    return 1;
  } finally {
    clearInterval(heartbeat);
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    await shutdownScopeResources(scopes);
  }
}

function fatal(message: string, _instance: FrontMcpInstance, logger?: FrontMcpLogger): number {
  if (logger) logger.error(message);
  else console.error(`[task-worker] ${message}`);
  return 2;
}

/**
 * Best-effort cleanup of long-lived scope resources before the worker exits.
 * Node's process exit will reclaim file descriptors anyway, but explicitly
 * destroying each scope's store also flushes any pending writes.
 */
async function shutdownScopeResources(scopes: readonly Scope[]): Promise<void> {
  for (const scope of scopes) {
    const storeAny = scope.taskStore as unknown as { destroy?: () => Promise<void> } | undefined;
    if (storeAny?.destroy) {
      try {
        await storeAny.destroy();
      } catch {
        /* ignore */
      }
    }
  }
}
