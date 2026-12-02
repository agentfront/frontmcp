import type { CacheStoreInterface } from './cache.types';

/** How often a call waiting on another instance reads the store for the result. */
const POLL_INTERVAL_MS = 50;

/** What {@link withinMs} answers for work that did not settle in time. */
const TIMED_OUT = Symbol('timed out');

/** The call that runs the tool for a missed key, and the lock it holds on a shared store. */
interface Flight {
  key: string;
  result: Promise<unknown>;
  resolve(value: unknown): void;
  lockToken: string | undefined;
}

/**
 * Concurrent identical cache misses run the tool once (`singleFlight`): the first leads, and the others wait for the
 * entry it stores. On a store that takes locks (Redis, Vercel KV) the lead holds one, so calls on other instances wait
 * too, reading the store until the entry appears or the lock goes. A wait, store calls included, ends after `waitMs`,
 * and the call then runs the tool itself.
 */
export class SingleFlight {
  /** What a call waits on, per key: the lead's result in this process, or a read of the shared store. */
  private readonly waits = new Map<string, Promise<unknown>>();
  private readonly flights = new WeakMap<object, Flight>();

  constructor(private readonly waitMs: number) {}

  /**
   * The result of the identical call running already, or undefined when `call` is to run the tool: it then leads,
   * until {@link finish}.
   */
  async join(store: CacheStoreInterface, key: string, call: object): Promise<unknown> {
    const running = this.waits.get(key);
    if (running) return orUndefined(await withinMs(running, this.waitMs));

    // Without a lock the lead is taken before anything is awaited, so no identical call of this process leads too
    if (!store.acquireLock) return this.lead(key, call, undefined);
    const deadline = Date.now() + this.waitMs;
    const locking = store.acquireLock(lockKeyOf(key), this.waitMs);
    const lockToken = await withinMs(locking, this.waitMs);
    if (lockToken === TIMED_OUT) {
      // The call runs the tool without leading; a lock the store grants later is given back
      locking.then((token) => token !== undefined && releaseInBackground(store, key, token)).catch(() => undefined);
      return undefined;
    }
    if (lockToken === undefined) return this.share(key, this.readWhenStored(store, key, deadline));

    // Another instance may have stored the entry and released its lock just before this call took it
    let stored: unknown;
    try {
      stored = orUndefined(await withinMs(store.getValue(key), deadline - Date.now()));
    } catch (error) {
      releaseInBackground(store, key, lockToken);
      throw error;
    }
    if (stored === undefined || stored === null) return this.lead(key, call, lockToken);
    releaseInBackground(store, key, lockToken);
    return stored;
  }

  private lead(key: string, call: object, lockToken: string | undefined): undefined {
    let resolve!: (value: unknown) => void;
    const result = new Promise<unknown>((settle) => (resolve = settle));
    this.waits.set(key, result);
    this.flights.set(call, { key, result, resolve, lockToken });
    return undefined;
  }

  /** End the flight `call` leads, if any: the calls waiting get `value` (undefined when nothing was stored). */
  finish(store: CacheStoreInterface, call: object, value: unknown): void {
    const flight = this.flights.get(call);
    if (!flight) return;
    this.flights.delete(call);
    if (this.waits.get(flight.key) === flight.result) this.waits.delete(flight.key);
    flight.resolve(value);
    if (flight.lockToken !== undefined) releaseInBackground(store, flight.key, flight.lockToken);
  }

  /** Let the other calls of this process for `key` wait on the same read of the store. */
  private async share(key: string, wait: Promise<unknown>): Promise<unknown> {
    this.waits.set(key, wait);
    try {
      return await wait;
    } finally {
      if (this.waits.get(key) === wait) this.waits.delete(key);
    }
  }

  /** The entry another instance stores for `key`, or undefined once its lock is gone or `deadline` has passed. */
  private async readWhenStored(store: CacheStoreInterface, key: string, deadline: number): Promise<unknown> {
    while (Date.now() < deadline) {
      await delay(Math.min(POLL_INTERVAL_MS, deadline - Date.now()));
      if (Date.now() >= deadline) return undefined;
      const value = await withinMs(store.getValue(key), deadline - Date.now());
      if (value === TIMED_OUT) return undefined;
      if (value !== undefined && value !== null) return value;
      if (Date.now() >= deadline) return undefined;
      const locked = await withinMs(store.exists(lockKeyOf(key)), deadline - Date.now());
      if (locked !== true) return undefined;
    }
    return undefined;
  }
}

/** What `work` settles with, or {@link TIMED_OUT} when it takes longer than `ms`. */
async function withinMs<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((settle) => {
    timer = setTimeout(() => settle(TIMED_OUT), Math.max(ms, 0));
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function orUndefined<T>(value: T | typeof TIMED_OUT): T | undefined {
  return value === TIMED_OUT ? undefined : value;
}

/**
 * Give a lock back without waiting for the store, so a release that never settles holds no call; the lock then
 * expires after `waitMs`.
 */
function releaseInBackground(store: CacheStoreInterface, key: string, lockToken: string): void {
  store.releaseLock?.(lockKeyOf(key), lockToken)?.catch(() => undefined);
}

/** A lock's key in the store, apart from the entries. */
function lockKeyOf(key: string): string {
  return `lock:${key}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((settle) => setTimeout(settle, ms));
}
