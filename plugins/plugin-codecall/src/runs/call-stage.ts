/**
 * How far the `tools:call-tool` run of a call a script made got, as the flow's own stage hooks report it, never as an
 * error says: a call whose input validation failed, or that a budget stopped as it entered its tool, never reached
 * its tool, so its run can pause there.
 */
type CallStage = 'dispatched' | 'validating-input' | 'input-valid';

const stageByCallContext = new WeakMap<object, CallStage>();
const refusalsBeforeTool = new WeakSet<object>();
const reachedByFailure = new WeakMap<object, boolean>();
const clientStops = new WeakSet<object>();

/** Follows the call flow CodeCall runs with `ctx`; returns whether it stopped while validating the call's input. */
export function trackCallStage(ctx: object): () => boolean {
  stageByCallContext.set(ctx, 'dispatched');
  return () => stageByCallContext.get(ctx) === 'validating-input';
}

/** From a stage hook of `tools:call-tool`: the call flow run with `ctx` reached `stage`. */
export function markCallStage(ctx: unknown, stage: Exclude<CallStage, 'dispatched'>): void {
  if (typeof ctx === 'object' && ctx !== null && stageByCallContext.has(ctx)) stageByCallContext.set(ctx, stage);
}

/** Marks the error a script's call failed with as a refusal before its tool ran: of its input, or by a budget. */
export function markRefusedBeforeTool<T extends object>(error: T): T {
  refusalsBeforeTool.add(error);
  return error;
}

/** Whether a call failed with an error {@link markRefusedBeforeTool} marked. */
export function isRefusedBeforeTool(error: unknown): boolean {
  return typeof error === 'object' && error !== null && refusalsBeforeTool.has(error);
}

/** Marks the error a script's call failed with by whether its tool's `execute()` was entered, whatever its code says. */
export function markToolReached<T extends object>(error: T, reached: boolean): T {
  reachedByFailure.set(error, reached);
  return error;
}

/** Whether the tool of a failed call was reached, by {@link markToolReached}; undefined when that is not known. */
export function toolReachedBy(error: unknown): boolean | undefined {
  return typeof error === 'object' && error !== null ? reachedByFailure.get(error) : undefined;
}

/**
 * Marks the error a script's call failed with once a client signal stopped the run: the call's own signal, or the stop
 * a later call got. The script gets it once the run's other calls settle, so each of them is recorded.
 */
export function markClientStop<T extends object>(error: T): T {
  clientStops.add(error);
  return error;
}

/** Whether a call failed with an error {@link markClientStop} marked. */
export function isClientStop(error: unknown): boolean {
  return typeof error === 'object' && error !== null && clientStops.has(error);
}
