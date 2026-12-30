/**
 * The async stores of FrontMCP (the request context, the running tool, the call surface, ...) as one group, so code can
 * leave the request it runs in, or keep that request and enter it again later.
 *
 * - On a runtime without native async context (`getAsyncContextMode()` is `'serialized'`), call `run` and
 *   {@link runOutsideRequest} with the request's turn held, or outside any request. Work that no request awaits (a
 *   timer, a listener, a close callback) is entered with `start` or {@link startOutsideRequest}, which take a turn.
 * - Work that every request shares runs with {@link runSharedWork}, called as `run` is, or is started with
 *   {@link startSharedWork}, which needs no turn.
 * - Async work that no request awaits is started with {@link startOutsideRequest}, and its function returns the promise:
 *   the browser class keeps the stores unset until that promise settles.
 * - Only stores made with {@link createRequestStore} are touched: those of the application and of other libraries keep
 *   what they hold.
 *
 * It uses only what both `AsyncLocalStorage` classes have, so one file serves Node, Workers and browsers.
 */
import { AsyncContextOverlapError, AsyncLocalStorage, getAsyncContextMode, runRequestExclusive } from '#async-context';

import { outliveRequest } from './cancellable-request';

type AnyStore = AsyncLocalStorage<unknown>;

/** The stores made with {@link createRequestStore}. */
const references = new Set<{ deref(): AnyStore | undefined }>();

/** What shared work keeps of a store's value, for the stores that say so. */
const sharedParts = new WeakMap<AnyStore, (value: unknown) => unknown>();

/**
 * A store that belongs to one object, such as a connection. The object forgets it when it closes: a runtime without
 * `WeakRef` (Workers with an older compatibility date) keeps it until then.
 * @internal
 */
export interface ObjectRequestStore<T> extends AsyncLocalStorage<T> {
  /** Takes the store out of the group. */
  unregister(): void;
}

/**
 * An `AsyncLocalStorage` that belongs to the group the functions below work on. `perObject`: one per instance of a
 * class, not one per module. `sharedPart`: what {@link runSharedWork} keeps of a request's value, since it belongs to the
 * platform and not to a caller; without it, or when it returns undefined, nothing.
 * @internal
 */
export function createRequestStore<T>(options: { perObject: true }): ObjectRequestStore<T>;
export function createRequestStore<T>(options?: {
  perObject?: false;
  sharedPart?: (value: T) => T | undefined;
}): AsyncLocalStorage<T>;
export function createRequestStore<T>({
  perObject = false,
  sharedPart,
}: { perObject?: boolean; sharedPart?: (value: T) => T | undefined } = {}): AsyncLocalStorage<T> {
  const store = new AsyncLocalStorage<T>();
  if (sharedPart) sharedParts.set(store as AnyStore, (value) => sharedPart(value as T));
  const reference = perObject && typeof WeakRef === 'function' ? new WeakRef(store) : { deref: () => store };
  references.add(reference);
  return perObject ? Object.assign(store, { unregister: () => void references.delete(reference) }) : store;
}

function* knownStores(): Generator<AnyStore> {
  for (const reference of references) {
    const store = reference.deref();
    if (store) yield store;
    else references.delete(reference);
  }
}

/** What {@link valueOf} returns for a store that does not answer. */
const REFUSED = Symbol('refused');

/** What `store` holds now; a store of the browser class refuses to answer while two runs of it overlap in the request. */
function valueOf(store: AnyStore): unknown {
  try {
    return store.getStore();
  } catch (error) {
    if (error instanceof AsyncContextOverlapError) return REFUSED;
    throw error;
  }
}

/** The value of each known store that holds one. */
function heldValues(): Map<AnyStore, unknown> {
  const values = new Map<AnyStore, unknown>();
  for (const store of knownStores()) {
    const value = valueOf(store);
    if (value !== undefined && value !== REFUSED) values.set(store, value);
  }
  return values;
}

/** The shared part of each known store that holds one. */
function heldSharedParts(): Map<AnyStore, unknown> {
  const values = new Map<AnyStore, unknown>();
  for (const [store, value] of heldValues()) {
    const part = sharedParts.get(store)?.(value);
    if (part !== undefined) values.set(store, part);
  }
  return values;
}

/** Runs `fn` with every known store holding its value in `values`, and unset when it has none there. */
function enter<R>(values: ReadonlyMap<AnyStore, unknown>, fn: () => R): R {
  let run = fn;
  for (const store of knownStores()) {
    const wanted = values.get(store);
    const current = valueOf(store);
    // A store that refuses to answer keeps refusing until its runs have ended, and holds nothing then
    if (current === wanted || current === REFUSED) continue;
    const inner = run;
    run = () => store.run(wanted, inner);
  }
  return run();
}

/**
 * A request that code can enter.
 * @internal
 */
export interface RequestEntry {
  /** Runs `fn` in the request now. The caller awaits the result, or `fn` is synchronous. */
  run<R>(fn: () => R): R;
  /** For work that no request awaits: takes a turn first. Awaited inside a request, it never ends in a browser build. */
  start<R>(fn: () => R | Promise<R>): Promise<R>;
}

const NOTHING: ReadonlyMap<AnyStore, unknown> = new Map();

/**
 * Runs `fn` outside every request: with every FrontMCP store unset.
 * @internal
 */
export function runOutsideRequest<R>(fn: () => R): R {
  return enter(NOTHING, fn);
}

/**
 * {@link runOutsideRequest} for work that no request awaits: takes a turn first, as {@link RequestEntry.start} does.
 * @internal
 */
export function startOutsideRequest<R>(fn: () => R | Promise<R>): Promise<R> {
  return runRequestExclusive(() => runOutsideRequest(fn));
}

/**
 * {@link runOutsideRequest} for work that every request shares: with native async context, it keeps each store's
 * `sharedPart` ({@link createRequestStore}).
 * @internal
 */
export function runSharedWork<R>(fn: () => R): R {
  return enter(getAsyncContextMode() === 'native' ? heldSharedParts() : NOTHING, fn);
}

/**
 * {@link runSharedWork} for async work, such as building a server on its first use; it returns the promise of `work`.
 * It needs no turn, so a request can await it, or go on beside it: without native async context that request is left
 * only until the first `await` of `work`, or until `work` ends when it is in a request of its own by then. On a Worker
 * it goes on after the request ended, for as long as `waitUntil` allows.
 * @internal
 */
export function startSharedWork<T>(work: () => Promise<T>): Promise<T> {
  let started!: Promise<T>;
  // A store of the browser class stays set until the promise its function returns settles. So it returns none, unless
  // the work runs inside a request it entered: stores have to be left in the reverse order they were entered in.
  const left = runSharedWork((): Promise<T> | undefined => {
    started = work();
    return heldValues().size > 0 ? started : undefined;
  });
  outliveRequest(started);
  return left ?? started;
}

/**
 * The request running now, with what every FrontMCP store holds, to enter it again later. Outside a request, the entry
 * runs its work outside every request.
 * @internal
 */
export function captureRequest(): RequestEntry {
  const values = heldValues();
  const run = <R>(fn: () => R): R => enter(values, fn);
  return { run, start: (fn) => runRequestExclusive(() => run(fn)) };
}

/**
 * Runs `fn` for each item: all at once with native async context (`Promise.all`), one after another without it, where
 * the first failure keeps the later items from starting.
 * @internal
 */
export async function runEach<T>(items: Iterable<T>, fn: (item: T) => Promise<void>): Promise<void> {
  const all = [...items];
  if (getAsyncContextMode() === 'native') {
    await Promise.all(all.map((item) => fn(item)));
    return;
  }
  for (const item of all) await fn(item);
}
