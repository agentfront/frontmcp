/** Takes what the tool of a task reports with `this.progress()`. */
export type TaskProgress = (progress: number, total?: number, message?: string) => void;

/**
 * The call contexts the task runner re-dispatches a task-augmented `tools/call` with, known by object, never by a field,
 * and what takes the progress of each.
 */
const taskRunContexts = new WeakMap<object, TaskProgress | undefined>();

/** Record `ctx` as the context of the task runner's own run of a task. */
export function markTaskRunContext(ctx: object, onProgress?: TaskProgress): void {
  taskRunContexts.set(ctx, onProgress);
}

/** What takes the progress of the task that runs with `ctx`. */
export function taskProgressOf(ctx: object): TaskProgress | undefined {
  return taskRunContexts.get(ctx);
}

/** Whether `ctx` is the context of the task runner's own run of a task. */
export function isTaskRunContext(ctx: unknown): boolean {
  return typeof ctx === 'object' && ctx !== null && taskRunContexts.has(ctx);
}

/** The task-run contexts whose call was counted against the rate limits before the run was handed over. */
const countedTaskRuns = new WeakSet<object>();

/** Record `ctx` as the context of a run whose call was counted against the rate limits. */
export function markCountedTaskRun(ctx: object): void {
  countedTaskRuns.add(ctx);
}

/** Whether the call of the run with `ctx` was counted against the rate limits. */
export function isCountedTaskRun(ctx: unknown): boolean {
  return typeof ctx === 'object' && ctx !== null && countedTaskRuns.has(ctx);
}

/** The task-run contexts whose call the server that started this worker counted against its limits. */
const admittedTaskRuns = new WeakSet<object>();

/** Record `ctx` as the context of a run that already has its place in the server's limits. */
export function markAdmittedTaskRun(ctx: object): void {
  admittedTaskRuns.add(ctx);
}

/** Whether the run with `ctx` already has its place in the server's limits. */
export function isAdmittedTaskRun(ctx: unknown): boolean {
  return typeof ctx === 'object' && ctx !== null && admittedTaskRuns.has(ctx);
}
