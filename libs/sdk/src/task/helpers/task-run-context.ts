/** The call contexts the task runner re-dispatches a task-augmented `tools/call` with, known by object, never by a field. */
const taskRunContexts = new WeakSet<object>();

/** Record `ctx` as the context of the task runner's own run of a task. */
export function markTaskRunContext(ctx: object): void {
  taskRunContexts.add(ctx);
}

/** Whether `ctx` is the context of the task runner's own run of a task. */
export function isTaskRunContext(ctx: unknown): boolean {
  return typeof ctx === 'object' && ctx !== null && taskRunContexts.has(ctx);
}
