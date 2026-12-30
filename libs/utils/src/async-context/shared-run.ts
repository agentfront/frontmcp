import { AsyncLocalStorage, getAsyncContextMode } from '#async-context';

import { isEdgeRuntime } from '../env';
import { startSharedWork } from './request-stores';

const BEAT_MS = 1_000;
/** How many looks in a row find no new beat before a request counts as gone. */
const MISSED_BEATS = 3;

/** The part of a Worker's `ctx` that keeps work going after the request's answer, or after its caller left. */
export interface PlatformContext {
  waitUntil?(work: Promise<unknown>): void;
}

/** The `ctx` of the Worker request that runs. Not a request store: it belongs to the platform, so no work leaves it. */
let platformContext: AsyncLocalStorage<PlatformContext> | undefined;

/**
 * Runs `fn` for a Worker's request, so that the {@link SharedRun}s it starts are kept going by its `ctx`. Not for a
 * request of a Durable Object, whose work goes on without it.
 * @internal
 */
export function runWithPlatformContext<R>(ctx: PlatformContext | undefined, fn: () => R): R {
  if (!ctx || !isEdgeRuntime() || getAsyncContextMode() !== 'native') return fn();
  platformContext ??= new AsyncLocalStorage<PlatformContext>();
  return platformContext.run(ctx, fn);
}

let isRefusalReported = false;

/** Lets `work` go on after the request ended, for as long as the platform allows. A refusal is said once: it serves on. */
function outliveRequest(ctx: PlatformContext | undefined, work: Promise<unknown>): void {
  const settled = work.catch(() => undefined);
  try {
    ctx?.waitUntil?.(settled);
  } catch (error) {
    if (isRefusalReported) return;
    isRefusalReported = true;
    console.warn(
      "[frontmcp] waitUntil() refused work that several requests share, such as the start of the server, so it ends with the request that started it. Pass the handler the Worker's own ctx, not a copy of its methods.",
      error,
    );
  }
}

/** Shows that the request it is made in still runs: on a Worker its timer stops when the platform ends that request. */
class Pulse {
  private beats = 0;
  private readonly timer: ReturnType<typeof setInterval> | undefined;

  constructor(mayEnd: boolean) {
    this.timer = mayEnd ? setInterval(() => this.beats++, BEAT_MS) : undefined;
  }

  /** Calls `onGone` once the request is gone, in the request that watches. Returns what ends the watch. */
  watch(onGone: () => void): () => void {
    if (this.timer === undefined) return () => undefined;
    let seen = this.beats;
    let missed = 0;
    let nextLook: ReturnType<typeof setTimeout>;
    // Counted, not timed, and each look is set by the one before: after a while without timers both sides get one turn
    const look = (): void => {
      missed = this.beats === seen ? missed + 1 : 0;
      seen = this.beats;
      if (missed === MISSED_BEATS) onGone();
      else nextLook = setTimeout(look, BEAT_MS);
    };
    nextLook = setTimeout(look, BEAT_MS);
    return () => clearTimeout(nextLook);
  }

  stop(): void {
    clearInterval(this.timer);
  }
}

type Launch = <T>(work: () => Promise<T>) => Promise<T>;

/**
 * Work under way for several requests, started outside every request; on a Worker it is kept going by `ctx`.
 * @internal
 */
export class SharedWork<T> {
  readonly promise: Promise<T>;
  private readonly pulse: Pulse;
  private isOver = false;

  constructor(
    work: () => Promise<T>,
    ctx: PlatformContext | undefined = platformContext?.getStore(),
    onOver?: (run: SharedWork<T>) => void,
    launch: Launch = startSharedWork,
  ) {
    this.pulse = new Pulse(ctx !== undefined && isEdgeRuntime());
    this.promise = launch(async () => work()).finally(() => {
      this.pulse.stop();
      this.isOver = true;
      onOver?.(this);
    });
    outliveRequest(ctx, this.promise);
  }

  /** What the work comes to, or `undefined` once the platform ended the request that does it. */
  async outcome(): Promise<{ value: T } | undefined> {
    let endWatch: (() => void) | undefined;
    const gone = new Promise<undefined>((resolve) => {
      endWatch = this.pulse.watch(() => resolve(undefined));
    });
    try {
      return await Promise.race([this.promise.then((value) => ({ value })), gone]);
    } catch (error) {
      // workerd rejects the promise of a request that is gone, though its work never ended
      if (this.isOver) throw error;
      return undefined;
    } finally {
      endWatch?.();
    }
  }
}

/**
 * Work that several requests wait for: the first one starts it, outside every request, and those that come meanwhile
 * join it, however long it takes. On a Worker it goes on when the request that started it ends, for as long as
 * `waitUntil` allows; a request that waits for work the platform ended notices within seconds, and starts it again.
 * @internal
 */
export class SharedRun<T> {
  private current?: SharedWork<T>;

  /** `launch` leaves the request that starts the work: `runSharedWork` for one that holds its turn until the end. */
  constructor(private readonly launch: Launch = startSharedWork) {}

  get isRunning(): boolean {
    return this.current !== undefined;
  }

  /**
   * The result of the work in progress, or of `start`, which is called when there is none. `ctx` comes from a request
   * whose work the platform ends with it: a Worker's, not a Durable Object's.
   */
  async join(start: () => Promise<T>, ctx = platformContext?.getStore()): Promise<T> {
    while (this.current) {
      const joined = this.current;
      const outcome = await joined.outcome();
      if (outcome) return outcome.value;
      this.leave(joined);
    }
    this.current = new SharedWork(start, ctx, (run) => this.leave(run), this.launch);
    return this.current.promise;
  }

  private leave(run: SharedWork<T>): void {
    if (this.current === run) this.current = undefined;
  }
}

/**
 * Work of several requests done one after another, in the order it was asked for. Work whose request the platform ended
 * keeps no later work waiting.
 * @internal
 */
export class SharedTurns {
  private readonly waitedFor = new Set<SharedWork<unknown>>();

  run<T>(work: () => Promise<T>): Promise<T> {
    const earlier = [...this.waitedFor];
    const inTurn = async (): Promise<T> => {
      for (const run of earlier) {
        await run.outcome().catch(() => undefined);
        this.waitedFor.delete(run);
      }
      return work();
    };
    const run = new SharedWork<unknown>(inTurn, undefined, (ended) => this.waitedFor.delete(ended));
    this.waitedFor.add(run);
    return run.promise as Promise<T>;
  }
}
