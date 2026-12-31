import { isInCancellableRequest, outliveRequest } from './cancellable-request';
import { startSharedWork } from './request-stores';

const BEAT_MS = 1_000;
/** How many looks in a row find no new beat before a request counts as gone. */
const MISSED_BEATS = 3;

/** Shows that the request it is made in still runs: on a Worker its timer stops when the platform ends that request. */
class Pulse {
  private beats = 0;
  private readonly timer: ReturnType<typeof setInterval> | undefined;

  constructor() {
    this.timer = isInCancellableRequest() ? setInterval(() => this.beats++, BEAT_MS) : undefined;
  }

  /** Whether the platform may end the request. */
  get mayStop(): boolean {
    return this.timer !== undefined;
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

export interface SharedRunOptions {
  /** Keep the first result and answer it from then on; a failure is not kept. */
  keepsResult?: boolean;
  /** The work is one caller's own and runs in the request that starts it. @default outside every request */
  inRequest?: boolean;
}

interface RunOptions {
  inRequest?: boolean;
  /** The turn this one waits for before it begins. */
  waitsFor?: Run<unknown>;
  onOver: () => void;
}

/** Work in progress that others wait for. On a Worker it ends unfinished when the platform ends its request. */
class Run<T> {
  readonly promise: Promise<T>;
  /** The run that does the work again after the platform ended this one. */
  next?: Run<T>;
  /** The turn this one waits for, until it begins. */
  waitsFor?: Run<unknown>;
  private isOver = false;
  private readonly pulse = new Pulse();

  constructor(work: () => Promise<T>, options: RunOptions) {
    this.waitsFor = options.waitsFor;
    const started = options.inRequest ? work() : startSharedWork(work);
    if (options.inRequest) outliveRequest(started);
    this.promise = started.finally(() => {
      this.pulse.stop();
      this.isOver = true;
      options.onOver();
    });
  }

  /** What the run came to, however long it takes; undefined once its request is gone. */
  async outcome(): Promise<{ value: T } | undefined> {
    let endWatch: (() => void) | undefined;
    const gone = new Promise<undefined>((resolve) => {
      endWatch = this.pulse.watch(() => resolve(undefined));
    });
    try {
      return await Promise.race([this.promise.then((value) => ({ value })), gone]);
    } catch (error) {
      // workerd rejects the promise of a request that is gone, though its run never ended
      if (this.isOver) throw error;
      return undefined;
    } finally {
      endWatch?.();
    }
  }

  /** Resolves once the run is over, and what it still waited for when its request went away. */
  async over(): Promise<void> {
    // Watched from the start, so several turns whose requests are gone take no longer than one
    const earlier = this.pulse.mayStop ? this.waitsFor?.over() : undefined;
    await this.outcome().catch(() => undefined);
    if (!this.isOver) await earlier;
  }
}

/**
 * Work that several requests wait for: the first one starts it, and those that come meanwhile join it, however long it
 * takes. On a Worker a run ends unfinished when the platform ends the request that started it; a request that waits for
 * it notices within seconds, and starts the work again.
 * @internal
 */
export class SharedRun<T> {
  private current?: Run<T>;
  /** The last run that the platform ended, until the work is started again. */
  private lapsed?: Run<T>;
  private kept?: { value: T };

  constructor(private readonly options: SharedRunOptions = {}) {}

  get isRunning(): boolean {
    return this.current !== undefined;
  }

  /** Whether a run is in progress, or its result is kept. */
  get isStarted(): boolean {
    return this.isRunning || this.kept !== undefined;
  }

  /** The kept result, or that of the run in progress, or of `work`, which is started when there is neither. */
  join(work: () => Promise<T>): Promise<T> {
    if (this.kept) return Promise.resolve(this.kept.value);
    if (this.current) return this.waitFor(this.current, work);
    const { inRequest, keepsResult } = this.options;
    const keep = async (): Promise<T> => {
      const value = await work();
      if (!keepsResult) return value;
      this.kept ??= { value };
      return this.kept.value;
    };
    const run: Run<T> = new Run(keep, { inRequest, onOver: () => this.leave(run) });
    this.current = run;
    if (this.lapsed) this.lapsed.next = run;
    this.lapsed = undefined;
    return run.promise;
  }

  /**
   * Waits for the run in progress. True once it is over, however it ended; false when there is none, or the platform
   * ended it, so that the next {@link join} starts the work.
   */
  async over(): Promise<boolean> {
    if (!this.current) return false;
    return this.outcomeOf(this.current).then(
      (outcome) => outcome !== undefined,
      () => true,
    );
  }

  private async waitFor(run: Run<T>, work: () => Promise<T>): Promise<T> {
    const outcome = await this.outcomeOf(run);
    return outcome ? outcome.value : this.join(work);
  }

  /** What `run` came to, or the one that did its work again: another request may have noticed the end earlier. */
  private async outcomeOf(run: Run<T>): Promise<{ value: T } | undefined> {
    const outcome = await run.outcome();
    if (outcome) return outcome;
    if (this.leave(run)) this.lapsed = run;
    return run.next && this.outcomeOf(run.next);
  }

  /** Whether `run` was still the one in progress. */
  private leave(run: Run<T>): boolean {
    if (this.current !== run) return false;
    this.current = undefined;
    return true;
  }
}

/** {@link SharedRun} for each key, such as one per caller. @internal */
export class SharedRuns<T> {
  private readonly runs = new Map<string, SharedRun<T>>();

  constructor(private readonly options: SharedRunOptions = {}) {}

  has(key: string): boolean {
    return this.runs.has(key);
  }

  clear(): void {
    this.runs.clear();
  }

  join(key: string, work: () => Promise<T>): Promise<T> {
    const shared = this.runs.get(key) ?? new SharedRun<T>(this.options);
    this.runs.set(key, shared);
    return shared.join(async () => {
      try {
        return await work();
      } finally {
        if (this.runs.get(key) === shared) this.runs.delete(key);
      }
    });
  }
}

/**
 * Work that runs one at a time for each key, in the order it came, each in the request that asks for it. On a Worker a
 * turn whose request the platform ended is passed over.
 * @internal
 */
export class Turns {
  private readonly last = new Map<string, Run<unknown>>();

  take<T>(key: string, work: () => Promise<T>): Promise<T> {
    const earlier = this.last.get(key);
    const inTurn = async (): Promise<T> => {
      await earlier?.over();
      turn.waitsFor = undefined;
      return work();
    };
    const turn: Run<T> = new Run(inTurn, {
      inRequest: true,
      waitsFor: earlier,
      onOver: () => {
        if (this.last.get(key) === turn) this.last.delete(key);
      },
    });
    this.last.set(key, turn);
    return turn.promise;
  }
}
