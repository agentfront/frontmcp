import { z } from '@frontmcp/lazy-zod';
import {
  captureRequest,
  createChangeFeed,
  createStorage,
  runSharedWork,
  SharedWork,
  startSharedWork,
  type ChangeFeed,
  type NamespacedStorage,
  type PublishOptions,
  type RootStorage,
  type StorageConfig,
} from '@frontmcp/utils';

import type {
  ProducedResourceKey,
  ResourceKey,
  ResourceKeyFamily,
  ResourceSnapshot,
  ResourceStoreHandle,
} from '../../common/metadata/materialized.metadata';
import { FrontMcpContextStorage } from '../../context/frontmcp-context-storage';
import { InvalidInputError, InvalidResourceStoreError, ResourceStoreClosedError } from '../../errors/mcp.error';
import { refuseServerStoresInBrowser } from '../../scope/browser-stores';

/** The backends with an atomic `setIfEquals`, which every write uses. */
const STORAGE_TYPES = ['memory', 'redis', 'sqlite'] as const;

/** A `createStorage()` config on a backend a resource store can write atomically. */
export type ResourceStoreStorage = StorageConfig & { type: (typeof STORAGE_TYPES)[number] };

export interface ResourceStoreOptions {
  /**
   * Where the values live, through the storage factory: `memory` (the default) serves this process only; `sqlite`
   * and `redis` are shared by every process that opens the same file or server, and each of them hears the others'
   * writes. Only these three have the atomic compare-and-set a write needs. Unless you set `fallback`, a backend
   * that fails to open is an error, not a silent switch to memory.
   */
  storage?: ResourceStoreStorage;
  /** How often a SQLite store checks `PRAGMA data_version` for another process's write, in milliseconds. @default 250 */
  pollIntervalMs?: number;
  /** Writes to one key within this window are announced once, in milliseconds. @default 50 */
  coalesceMs?: number;
  /** Told of a failed poll, subscription or announcement, and of a listener that threw. */
  onError?: (error: unknown) => void;
}

export interface ResourceKeyOptions<T> {
  /** The value read before the first write; stored as JSON like every value, so it must be one JSON can hold. */
  initial?: T;
}

/** How a producer-backed key reruns its producer while someone subscribes. */
export interface ProducedKeyThrottle {
  /** The least time from the end of one run to the start of the next, in milliseconds; dirty marks meanwhile make one run. @default 50 */
  minIntervalMs?: number;
  /** The next run waits at least this many times as long as the last run took, so a costly producer runs less often. @default 1 */
  costFactor?: number;
}

/** A key whose value `produce` computes (`key(name, { produce })`), instead of a writer setting it. */
export interface ProducedKeyOptions<T> extends ProducedKeyThrottle {
  /**
   * Computes the value; stored as JSON like every value. It runs on a read of a dirty key, and after `markDirty()`
   * while someone subscribes, in the process that declares the key: never while the key is clean. Every reader is
   * served the value, so it runs outside every request and finds no caller in the request context.
   */
  produce: () => T | Promise<T>;
}

/** A family of producer-backed keys: `produce` gets the parameters of the key it computes. */
export interface ProducedFamilyOptions<T> extends ProducedKeyThrottle {
  produce: (params: Record<string, string>) => T | Promise<T>;
}

const DEFAULT_MIN_INTERVAL_MS = 50;
const DEFAULT_COST_FACTOR = 1;
/** A family keeps the keys of this many parameter sets; past it, it forgets keys no one subscribes to. */
const FAMILY_KEYS_KEPT = 1_000;
/** How many of its keys a family looks at to forget idle ones, each time it is asked for a key. */
const FAMILY_KEYS_CHECKED_PER_LOOKUP = 32;
/** How long the stored output of a producer-backed family key outlives its last write, in seconds: a day. */
const PRODUCED_FAMILY_RECORD_TTL_SECONDS = 24 * 60 * 60;
/** The most characters the parameters of one family key take, percent-encoded; longer ones are refused. */
export const MAX_RESOURCE_KEY_PARAMS_LENGTH = 2048;

const producerOptionsSchema = z
  .object({
    produce: z.custom<(...args: never[]) => unknown>((value) => typeof value === 'function', {
      message: 'produce must be a function that returns the value',
    }),
    minIntervalMs: z.number().int().nonnegative().optional(),
    costFactor: z.number().nonnegative().finite().optional(),
  })
  .strict();

function parseProducer(subject: string, options: unknown): void {
  const parsed = producerOptionsSchema.safeParse(options);
  if (parsed.success) return;
  const problems = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'options'}: ${issue.message}`);
  throw new InvalidResourceStoreError(`${subject}: ${problems.join('; ')}`);
}

function isProducerOptions(options: object): options is ProducedKeyThrottle & { produce: unknown } {
  return 'produce' in options;
}

/** The key name of one parameter set: the parameters in name order, as a query string. */
function memberName(family: string, params: Record<string, string>): string {
  return `${family}?${encodedParams(params)}`;
}

/** The parameters in name order as a query string, or an `InvalidInputError` when they are too long or ill-formed. */
function encodedParams(params: Record<string, string>): string {
  const names = Object.keys(params).sort();
  const length = names.reduce((total, name) => total + name.length + params[name].length, 0);
  let query = '';
  if (length <= MAX_RESOURCE_KEY_PARAMS_LENGTH) {
    try {
      query = names.map((name) => `${encodeURIComponent(name)}=${encodeURIComponent(params[name])}`).join('&');
    } catch {
      throw new InvalidInputError('The parameters of a resource key must be well-formed text');
    }
  }
  if (length > MAX_RESOURCE_KEY_PARAMS_LENGTH || query.length > MAX_RESOURCE_KEY_PARAMS_LENGTH) {
    throw new InvalidInputError(
      `The parameters of a resource key take at most ${MAX_RESOURCE_KEY_PARAMS_LENGTH} characters, percent-encoded`,
    );
  }
  return query;
}

/** Throws the `InvalidInputError` a family's `key(params)` would throw for `params`, without making the key. */
export function assertResourceKeyParams(params: Record<string, string>): void {
  encodedParams(params);
}

const resourceStoreOptionsSchema = z
  .object({
    storage: z
      .object({ type: z.enum(STORAGE_TYPES) })
      .passthrough()
      .optional(),
    pollIntervalMs: z.number().int().positive().optional(),
    coalesceMs: z.number().int().nonnegative().optional(),
    onError: z.custom<(error: unknown) => void>((value) => typeof value === 'function').optional(),
  })
  .strict();

interface StoredRecord<T> {
  value: T;
  revision: number;
  updatedAt?: string;
}

interface OpenStore {
  storage: NamespacedStorage;
  root: RootStorage;
  feed: ChangeFeed;
}

/** What a key needs from its store beyond the public API. */
interface KeyBackend {
  /**
   * The storage, opened on first use. With the `epoch` a write started in, a store closed since then refuses it
   * (`ResourceStoreClosedError`) instead of opening its storage again.
   */
  storage(epoch?: number): Promise<NamespacedStorage>;
  /** Tell the listeners of `topic`; nothing once the store closed after `epoch`. */
  publish(topic: string, epoch?: number, options?: PublishOptions): Promise<void>;
  /** Moves on each close: storage opened after it is a new one, which may hold none of the values. */
  epoch(): number;
  reportError(error: unknown): void;
}

const NAMESPACE = 'frontmcp-resources';

/**
 * `listener`, called in the request running now by whoever calls it. The call takes no turn in a browser build without
 * AsyncContext, since the request that has the turn may be waiting for it; there, an async listener has the request
 * until its first `await`.
 */
function inThisRequest<A extends unknown[]>(listener: (...args: A) => void): (...args: A) => void {
  const request = captureRequest();
  return (...args) =>
    request.run(() => {
      listener(...args);
    });
}

/** The {@link inThisRequest} call of each topic listener, by the request that subscribed it. */
const topicCalls = new WeakMap<object, WeakMap<() => void, () => void>>();
/**
 * Stands there for code outside every request, and for work that every caller shares. A server sets its other stores
 * inside a `FrontMcpContext` only, so without one there are no two requests to tell apart.
 */
const NO_REQUEST = {};

function runningRequest(): object {
  try {
    const context = new FrontMcpContextStorage().getStore();
    return context && !context.bindingsOnly ? context : NO_REQUEST;
  } catch {
    // A browser context does not answer while two runs of it overlap
    return {};
  }
}

/** The one call of `listener` for the request running now: a topic keeps a function once, however often it is added. */
function topicCallOf(listener: () => void): () => void {
  const request = runningRequest();
  const calls = topicCalls.get(request) ?? new WeakMap<() => void, () => void>();
  topicCalls.set(request, calls);
  const call = calls.get(listener) ?? inThisRequest(listener);
  calls.set(listener, call);
  return call;
}

/**
 * Values with a revision, kept in a storage that several processes can share; `@Resource({ from: store.key(name) })`
 * serves one of them, and its subscribers learn of every write. The topic API (`subscribe`, `publish`) is the same
 * change feed, for other live views such as SSE routes: a key's topic is its name.
 */
export class ResourceStore implements ResourceStoreHandle {
  private opened?: Promise<OpenStore>;
  private connections = 0;
  private closes = 0;
  private readonly backend: KeyBackend = {
    storage: async (epoch) => {
      if (epoch !== undefined && epoch !== this.closes) throw new ResourceStoreClosedError();
      return (await this.open()).storage;
    },
    publish: async (topic, epoch, options) => {
      if (epoch === undefined || epoch === this.closes) await this.publish(topic, options);
    },
    epoch: () => this.closes,
    reportError: (error) => this.options.onError?.(error),
  };

  constructor(private readonly options: ResourceStoreOptions = {}) {}

  key<T>(name: string, options: ProducedKeyOptions<T>): ProducedResourceKey<T>;
  key<T>(name: string, options: ResourceKeyOptions<T> & { initial: T }): ResourceKey<T>;
  key<T>(name: string, options?: ResourceKeyOptions<T>): ResourceKey<T | undefined>;
  key<T>(
    name: string,
    options: ResourceKeyOptions<T> | ProducedKeyOptions<T> = {},
  ): ResourceKey<T | undefined> | ProducedResourceKey<T> {
    requireName('key', name);
    if (isProducerOptions(options)) {
      parseProducer(`key "${name}"`, options);
      const { produce, ...throttle } = options as ProducedKeyOptions<T>;
      return new ProducedKey<T>(this, this.backend, name, produce, throttle);
    }
    return new StoredResourceKey<T | undefined>(this, this.backend, name, initialRecordOf(name, options.initial));
  }

  /**
   * The keys of one parameter set each, for `@ResourceTemplate({ from })`: `family.key({ table: 'users' })` is the
   * key that `db://tables/users` reads. With `produce`, each key is producer-backed and `produce` gets its parameters.
   */
  family<T>(name: string, options: ProducedFamilyOptions<T>): ResourceKeyFamily<T, ProducedResourceKey<T>>;
  family<T>(name: string, options: ResourceKeyOptions<T> & { initial: T }): ResourceKeyFamily<T>;
  family<T>(name: string, options?: ResourceKeyOptions<T>): ResourceKeyFamily<T | undefined>;
  family<T>(
    name: string,
    options: ResourceKeyOptions<T> | ProducedFamilyOptions<T> = {},
  ): ResourceKeyFamily<T | undefined> | ResourceKeyFamily<T, ProducedResourceKey<T>> {
    requireName('family', name);
    if (isProducerOptions(options)) {
      parseProducer(`family "${name}"`, options);
      const { produce, ...throttle } = options as ProducedFamilyOptions<T>;
      const family: KeyFamily<T, ProducedResourceKey<T>> = new KeyFamily<T, ProducedResourceKey<T>>(
        this,
        name,
        (memberKey, params) =>
          new ProducedKey<T>(this, this.backend, memberKey, () => produce(params), throttle, {
            ttlSeconds: PRODUCED_FAMILY_RECORD_TTL_SECONDS,
          }),
        (memberKey, params) => new FamilyKeyHandle<T>(family, memberKey, params),
      );
      return family;
    }
    const initialRecord = initialRecordOf(name, options.initial);
    return new KeyFamily(this, name, (memberKey) => {
      return new StoredResourceKey<T | undefined>(this, this.backend, memberKey, initialRecord);
    });
  }

  /**
   * Call `listener` when `topic` is published, in this process or in another one that shares the storage. It runs in the
   * request that subscribed, not in the publisher's; subscribed outside a request, it runs in none. A function that two
   * requests subscribe is called for each of them, until the one returned here stops it; one that a request subscribes
   * twice is called once.
   */
  subscribe(topic: string, listener: () => void): () => void {
    const call = topicCallOf(listener);
    let stopped = false;
    let unsubscribe: (() => void) | undefined;
    this.open().then(
      ({ feed }) => {
        if (!stopped) unsubscribe = feed.subscribe(topic, call);
      },
      (error) => this.backend.reportError(error),
    );
    return () => {
      stopped = true;
      unsubscribe?.();
    };
  }

  /** Tell the listeners of `topic`, here and in the other processes, that it changed. */
  async publish(topic: string, options?: PublishOptions): Promise<void> {
    const { feed } = await this.open();
    await feed.publish(topic, options);
  }

  /** Open the storage and the change feed; the store stays open until each `connect()` has had its `close()`. */
  async connect(): Promise<void> {
    this.connections++;
    try {
      await this.open();
    } catch (error) {
      this.connections--;
      throw error;
    }
  }

  /** Close the feed and the storage, unless another `connect()` still holds them; the next use opens them again. */
  async close(): Promise<void> {
    if (this.connections > 1) {
      this.connections--;
      return;
    }
    this.connections = 0;
    // A producer run that began before this close must not open the storage again when it ends.
    this.closes++;
    const opened = this.opened;
    this.opened = undefined;
    if (!opened) return;
    const { feed, root } = await opened.catch(() => ({ feed: undefined, root: undefined }));
    await feed?.close();
    await root?.disconnect();
  }

  private open(): Promise<OpenStore> {
    if (!this.opened) {
      // Everyone shares the connection and its timers, so they belong to no request
      let opening!: Promise<OpenStore>;
      runSharedWork(() => {
        opening = this.openStorage();
      });
      opening.catch(() => {
        if (this.opened === opening) this.opened = undefined;
      });
      this.opened = opening;
    }
    return this.opened;
  }

  private async openStorage(): Promise<OpenStore> {
    const { storage = { type: 'memory' }, pollIntervalMs, coalesceMs } = this.options;
    refuseServerStoresInBrowser({
      resourceStore: storage.type === 'memory' ? undefined : `storage: { type: '${storage.type}' }`,
    });
    const root = await createStorage({ fallback: 'error', ...storage });
    const namespaced = root.namespace(NAMESPACE);
    const feed = createChangeFeed(namespaced, {
      pollIntervalMs,
      coalesceMs,
      onError: (error) => this.backend.reportError(error),
    });
    return { root, storage: namespaced, feed };
  }
}

function requireName(kind: 'key' | 'family', name: string): void {
  if (typeof name !== 'string' || name.length === 0) {
    throw new InvalidResourceStoreError(`a ${kind} needs a name, such as ${kind}("board")`);
  }
}

function initialRecordOf<T>(name: string, initial: T | undefined): string {
  try {
    return JSON.stringify({ value: initial, revision: 0 } satisfies StoredRecord<T | undefined>);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new InvalidResourceStoreError(`the initial value of key "${name}" cannot be stored as JSON: ${reason}`);
  }
}

/**
 * Whether a subscriber that last saw `last` is told of `snapshot`: another revision, or the same revision of a record
 * made again (once it expired) with other output; the same output under a new record is not news.
 */
function isNewSnapshot<T>(snapshot: ResourceSnapshot<T>, last: ResourceSnapshot<T> | undefined): boolean {
  if (!last || snapshot.revision !== last.revision) return true;
  if (snapshot.updatedAt === last.updatedAt) return false;
  return JSON.stringify(snapshot.value) !== JSON.stringify(last.value);
}

class StoredResourceKey<T> implements ResourceKey<T> {
  protected readonly recordKey: string;
  /** A write stored the record, but its expiry could not be set: the next read sets it. */
  private expiryPending = false;

  constructor(
    readonly store: ResourceStore,
    protected readonly backend: KeyBackend,
    readonly name: string,
    /** The revision-0 record, as JSON: what a read serves until the first write, and what that write starts from. */
    private readonly initialRecord: string,
    /** With `ttlSeconds`, the record and its change counter expire that long after the last write. */
    private readonly retention: { ttlSeconds?: number } = {},
  ) {
    this.recordKey = `value:${name}`;
  }

  async get(): Promise<ResourceSnapshot<T>> {
    return (await this.stored()) ?? this.parse(null);
  }

  /** The stored record, or undefined before the first write and once it expired or was deleted. */
  protected async stored(): Promise<ResourceSnapshot<T> | undefined> {
    const storage = await this.backend.storage();
    const raw = await storage.get(this.recordKey);
    if (raw !== null && this.expiryPending) await this.setExpiry(storage);
    return raw === null ? undefined : this.parse(raw);
  }

  /** Give the record its expiry again; one that cannot be set stays pending for the next read or write. */
  private async setExpiry(storage: NamespacedStorage): Promise<void> {
    const { ttlSeconds } = this.retention;
    if (ttlSeconds === undefined) return;
    try {
      await storage.expire(this.recordKey, ttlSeconds);
      this.expiryPending = false;
    } catch (error) {
      this.expiryPending = true;
      this.backend.reportError(error);
    }
  }

  /** What a subscription reads to learn of a new revision. */
  protected current(): Promise<ResourceSnapshot<T>> {
    return this.get();
  }

  set(value: T): Promise<ResourceSnapshot<T>> {
    return this.update(() => value);
  }

  update(change: (current: T) => T | Promise<T>): Promise<ResourceSnapshot<T>> {
    return this.write(change, false);
  }

  /**
   * Store what `change` makes of the value; with `onlyIfChanged`, output with the same JSON keeps the revision. With
   * the `epoch` it began in, a write the store closed during fails instead of opening the store again.
   */
  protected async write(
    change: (current: T) => T | Promise<T>,
    onlyIfChanged: boolean,
    epoch?: number,
  ): Promise<ResourceSnapshot<T>> {
    const storage = await this.backend.storage(epoch);
    const { ttlSeconds } = this.retention;
    for (;;) {
      const raw = await storage.get(this.recordKey);
      if (raw === null) {
        // Every first writer stores the same revision-0 record, so the race to create it is harmless.
        await storage.set(this.recordKey, this.initialRecord, { ifNotExists: true, ttlSeconds });
        continue;
      }
      const current = this.parse(raw);
      const value = await change(current.value);
      if (onlyIfChanged && current.revision > 0 && JSON.stringify(value) === JSON.stringify(current.value)) {
        return current;
      }
      const next = JSON.stringify({
        value,
        revision: current.revision + 1,
        updatedAt: new Date().toISOString(),
      } satisfies StoredRecord<T>);
      if (await storage.setIfEquals(this.recordKey, raw, next)) {
        // The write is committed: it is announced whether or not its expiry could be set
        await this.setExpiry(storage);
        await this.backend
          .publish(this.name, epoch, ttlSeconds === undefined ? undefined : { ttlSeconds })
          .catch((error) => this.backend.reportError(error));
        return this.parse(next);
      }
    }
  }

  subscribe(listener: (snapshot: ResourceSnapshot<T>) => void): () => void {
    const call = inThisRequest(listener);
    let active = true;
    let seen: Promise<ResourceSnapshot<T> | undefined> = this.current().then(
      (snapshot) => snapshot,
      () => undefined,
    );
    const check = async (last: ResourceSnapshot<T> | undefined): Promise<ResourceSnapshot<T> | undefined> => {
      if (!active) return last;
      let snapshot: ResourceSnapshot<T>;
      try {
        snapshot = await this.current();
      } catch (error) {
        this.backend.reportError(error);
        return last;
      }
      if (!active || !isNewSnapshot(snapshot, last)) return snapshot;
      try {
        call(snapshot);
      } catch (error) {
        this.backend.reportError(error);
      }
      return snapshot;
    };
    const stop = this.store.subscribe(this.name, () => {
      seen = seen.then(check);
    });
    return () => {
      active = false;
      stop();
    };
  }

  private parse(raw: string | null): ResourceSnapshot<T> {
    const record = JSON.parse(raw ?? this.initialRecord) as StoredRecord<T>;
    return record.updatedAt === undefined
      ? { value: record.value, revision: record.revision }
      : { value: record.value, revision: record.revision, updatedAt: record.updatedAt };
  }
}

/**
 * A key whose value `produce` computes. It is dirty until its first run in this process, and again after each
 * `markDirty()`. A read of a dirty key runs the producer and waits for it; while someone subscribes, a dirty key runs
 * it on a timer, no sooner than `minIntervalMs` and `costFactor` times the last run's duration after the last run, so
 * a burst of dirty marks makes one run. A run whose output has the JSON already stored keeps the revision. Every reader
 * is served the output, so the producer runs outside the request that starts it.
 */
class ProducedKey<T> extends StoredResourceKey<T> implements ProducedResourceKey<T> {
  /** Moves on each `markDirty()`; the key is clean once a run that started at the current one has stored its output. */
  private generation = 1;
  private producedGeneration = 0;
  /** The store's epoch the stored output was produced in: after a close, the reopened storage may not hold it. */
  private producedEpoch = -1;
  private run?: SharedWork<ResourceSnapshot<T>>;
  private runGeneration = 0;
  private runEpoch = -1;
  private timer?: ReturnType<typeof setTimeout>;
  private subscribers = 0;
  private lastEndedAt = -Infinity;
  private lastDurationMs = 0;
  private readonly minIntervalMs: number;
  private readonly costFactor: number;

  constructor(
    store: ResourceStore,
    backend: KeyBackend,
    name: string,
    private readonly produce: () => T | Promise<T>,
    throttle: ProducedKeyThrottle,
    retention?: { ttlSeconds?: number },
  ) {
    super(store, backend, name, initialRecordOf(name, undefined), retention);
    this.minIntervalMs = throttle.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
    this.costFactor = throttle.costFactor ?? DEFAULT_COST_FACTOR;
  }

  /** No one subscribes and no run is due or running: what a family may forget. */
  get idle(): boolean {
    return this.subscribers === 0 && !this.run && !this.timer;
  }

  markDirty(): void {
    this.generation++;
    if (this.subscribers > 0) this.schedule();
  }

  override async get(): Promise<ResourceSnapshot<T>> {
    for (;;) {
      if (!this.run) {
        if (this.dirty) return this.start();
        const stored = await this.stored();
        if (stored) return stored;
        // The stored output expired or was deleted, so it is produced again.
        if (!this.run) this.generation++;
        continue;
      }
      const run = this.run;
      const isCurrent = this.runGeneration === this.generation && this.runEpoch === this.backend.epoch();
      const outcome = await (isCurrent ? run.outcome() : run.outcome().catch(() => undefined));
      if (isCurrent && outcome) return outcome.value;
      if (this.run === run) this.run = undefined;
    }
  }

  /** Deletes the stored output, for a family that forgets this key; a later read produces it again. */
  forgetStored(): void {
    this.backend
      .storage()
      .then((storage) => storage.delete(this.recordKey))
      .catch((error: unknown) => this.backend.reportError(error));
  }

  /** Marked dirty since the last stored run, or the store closed since then, so its storage may not hold the output. */
  private get dirty(): boolean {
    return this.producedGeneration < this.generation || this.producedEpoch !== this.backend.epoch();
  }

  /** A subscription reads the stored value: only a read or the throttled timer runs the producer. */
  protected override current(): Promise<ResourceSnapshot<T>> {
    return super.get();
  }

  override subscribe(listener: (snapshot: ResourceSnapshot<T>) => void): () => void {
    this.subscribers++;
    const stop = super.subscribe(listener);
    this.schedule();
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      stop();
      if (--this.subscribers > 0) return;
      clearTimeout(this.timer);
      this.timer = undefined;
    };
  }

  private schedule(): void {
    if (this.timer || this.run || !this.dirty) return;
    const waitMs = Math.max(this.minIntervalMs, this.lastDurationMs * this.costFactor);
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        if (this.subscribers > 0 && !this.run && this.dirty) {
          // The run reports its failure; no read waits for it.
          this.start().catch(() => undefined);
        }
      },
      Math.max(0, this.lastEndedAt + waitMs - performance.now()),
    );
    this.timer.unref?.();
  }

  private start(): Promise<ResourceSnapshot<T>> {
    return startSharedWork(() => this.runProducer());
  }

  private runProducer(): Promise<ResourceSnapshot<T>> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const generation = (this.runGeneration = this.generation);
    const epoch = (this.runEpoch = this.backend.epoch());
    const startedAt = performance.now();
    const run = new SharedWork(() => this.produceAndStore(generation, epoch));
    this.run = run;
    const settle = (produced: boolean) => {
      this.lastEndedAt = performance.now();
      this.lastDurationMs = this.lastEndedAt - startedAt;
      if (this.run === run) this.run = undefined;
      // A failed run waits for the next dirty mark or read, so a failing producer is not rerun on every interval.
      if (this.subscribers > 0 && (produced || this.generation !== generation)) this.schedule();
    };
    // Every failed run is told to onError once, here: one a read started fails that read too.
    run.promise.then(
      () => settle(true),
      (error: unknown) => {
        settle(false);
        // A run the store closed under failed for no fault of the producer.
        if (!(error instanceof ResourceStoreClosedError)) this.backend.reportError(error);
      },
    );
    return run.promise;
  }

  private async produceAndStore(generation: number, epoch: number): Promise<ResourceSnapshot<T>> {
    const value = await this.produce();
    let snapshot: ResourceSnapshot<T>;
    try {
      snapshot = await this.write(() => value, true, epoch);
    } catch (error) {
      throw error instanceof ResourceStoreClosedError ? new ResourceStoreClosedError(this.name) : error;
    }
    this.producedGeneration = Math.max(this.producedGeneration, generation);
    this.producedEpoch = epoch;
    return snapshot;
  }
}

/**
 * What `key(params)` of a computed family returns: each call goes to the key the family holds for those parameters
 * now, made again if the family forgot it. So a handle a caller kept after the family forgot its idle key still
 * marks, reads and follows the key that resources serve, instead of a stale copy of its own.
 */
class FamilyKeyHandle<T> implements ProducedResourceKey<T> {
  constructor(
    private readonly family: KeyFamily<T, ProducedResourceKey<T>>,
    readonly name: string,
    private readonly params: Record<string, string>,
  ) {}

  get store(): ResourceStore {
    return this.family.store;
  }

  get(): Promise<ResourceSnapshot<T>> {
    return this.family.liveKey(this.params).get();
  }

  set(value: T): Promise<ResourceSnapshot<T>> {
    return this.family.liveKey(this.params).set(value);
  }

  update(change: (current: T) => T | Promise<T>): Promise<ResourceSnapshot<T>> {
    return this.family.liveKey(this.params).update(change);
  }

  subscribe(listener: (snapshot: ResourceSnapshot<T>) => void): () => void {
    return this.family.liveKey(this.params).subscribe(listener);
  }

  markDirty(): void {
    this.family.liveKey(this.params).markDirty();
  }
}

interface FamilyMember<Key> {
  /** The key that holds the state. */
  key: Key;
  /** What `key(params)` returns: the key itself, or, for a computed family, a handle that follows the live key. */
  handle: Key;
}

/** The keys of a family by parameter set, made on first use; past {@link FAMILY_KEYS_KEPT}, idle ones are forgotten. */
class KeyFamily<T, Key extends ResourceKey<T>> implements ResourceKeyFamily<T, Key> {
  private readonly members = new Map<string, FamilyMember<Key>>();

  constructor(
    readonly store: ResourceStore,
    readonly name: string,
    private readonly create: (memberKey: string, params: Record<string, string>) => Key,
    private readonly handleOf?: (memberKey: string, params: Record<string, string>) => Key,
  ) {}

  key(params: Record<string, string>): Key {
    return this.member(params).handle;
  }

  /** The key the family holds for `params` now, made again if it was forgotten. */
  liveKey(params: Record<string, string>): Key {
    return this.member(params).key;
  }

  private member(params: Record<string, string>): FamilyMember<Key> {
    const memberKey = memberName(this.name, params);
    let member = this.members.get(memberKey);
    if (member) {
      this.members.delete(memberKey);
    } else {
      const key = this.create(memberKey, { ...params });
      member = { key, handle: this.handleOf ? this.handleOf(memberKey, { ...params }) : key };
    }
    this.members.set(memberKey, member);
    this.forgetIdleKeys(memberKey);
    return member;
  }

  /** Forgets the oldest idle keys past the limit, a few per call and never `returning`; a busy key moves last. */
  private forgetIdleKeys(returning: string): void {
    let checked = 0;
    for (const [memberKey, member] of this.members) {
      if (this.members.size <= FAMILY_KEYS_KEPT || checked++ >= FAMILY_KEYS_CHECKED_PER_LOOKUP) return;
      if (memberKey === returning) continue;
      this.members.delete(memberKey);
      const { key } = member;
      if (!(key instanceof ProducedKey)) continue;
      if (key.idle) key.forgetStored();
      else this.members.set(memberKey, member);
    }
  }
}

/**
 * Declare a resource store: values with a revision that `@Resource({ from: store.key(name) })` serves and keeps its
 * subscribers up to date with, from a write in any process that shares the storage.
 *
 * @example
 * ```typescript
 * export const lens = resourceStore({ storage: { type: 'sqlite', sqlite: { path: '.lens/state.sqlite' } } });
 * export const slowQueries = lens.key<SlowQuery[]>('slow-queries', { initial: [] });
 *
 * @Resource({ name: 'slow-queries', uri: 'db://slow-queries', mimeType: 'application/json', from: slowQueries })
 * export class SlowQueriesResource extends MaterializedResourceContext {}
 *
 * // In a tool, a reducer or another process:
 * await slowQueries.update((queries) => [...queries, query]);
 * ```
 */
export function resourceStore(options: ResourceStoreOptions = {}): ResourceStore {
  const parsed = resourceStoreOptionsSchema.safeParse(options);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'options'}: ${issue.message}`);
    throw new InvalidResourceStoreError(problems.join('; '));
  }
  return new ResourceStore(options);
}
