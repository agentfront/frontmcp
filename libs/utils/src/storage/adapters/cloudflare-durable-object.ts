/**
 * A store kept in one Cloudflare Durable Object instance. One instance serves every call, and its input gates keep
 * the calls of one request from interleaving with another's, so reads see every write and compare-and-set is atomic.
 *
 * - {@link DurableObjectStorageAdapter} runs inside the Durable Object, on its `state.storage`.
 * - {@link serveDurableObjectStorageCall} answers the Worker's calls in the Durable Object's `fetch`.
 * - {@link CloudflareDurableObjectStorageAdapter} is the Worker side: each call is a request to the instance.
 */
import { StorageNotSupportedError, StorageOperationError } from '../errors';
import type {
  CloudflareDurableObjectAdapterOptions,
  CloudflareDurableObjectNamespace,
  CompareAndSetOptions,
  MessageHandler,
  SetEntry,
  SetOptions,
  StorageAdapter,
  Unsubscribe,
} from '../types';
import { createGlobMatcher, literalPrefixOf } from '../utils/pattern';
import { BaseStorageAdapter } from './base';
import { checkedBinding, DEFAULT_DURABLE_OBJECT_STORE_BINDING, workerBinding } from './cloudflare-bindings';

/** Minimal structural view of a Durable Object's `state.storage` key-value API. */
export interface DurableObjectKeyValueStorage {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  list(options?: { prefix?: string; startAfter?: string; limit?: number }): Promise<Map<string, unknown>>;
  /** The Durable Object alarm; without it expired rows are dropped only when read. */
  getAlarm?(): Promise<number | null>;
  setAlarm?(scheduledTime: number): Promise<void>;
}

interface StoredEntry {
  value: string;
  expiresAt?: number;
}

/** A sweep that goes on with the next alarm: the last key it read, and the earliest expiry left before that key. */
interface UnfinishedSweep {
  after: string;
  nextExpiry?: number;
}

/** Sweeps start on whole multiples of this, since each one reads every entry, which Cloudflare bills by the row. */
const SWEEP_INTERVAL_MS = 60_000;

/** How many entries one alarm reads: a sweep holds back the calls that arrive, and has their values in memory. */
const ENTRIES_PER_ALARM = 100;

/** How far ahead a sweep sets the next alarm at least: one set to the time of the alarm that runs is dropped with it. */
const NEXT_ALARM_MS = 10;

/** The instance a Durable Object store addresses when its options name none. */
export const DEFAULT_DURABLE_OBJECT_STORE_NAME = 'frontmcp-store';

const STORE_URL = 'https://frontmcp-store.internal/';

const BACKEND = 'durable-object';

export const DURABLE_OBJECT_STORE_OPERATIONS = [
  'get',
  'set',
  'delete',
  'exists',
  'mget',
  'mset',
  'mdelete',
  'expire',
  'extendTtl',
  'ttl',
  'keys',
  'count',
  'incr',
  'decr',
  'incrBy',
  'deleteIfEquals',
  'expireIfEquals',
  'setIfEquals',
  'setIfAbsent',
] as const;

type StoreOperation = (typeof DURABLE_OBJECT_STORE_OPERATIONS)[number];

function isStoredEntry(value: unknown): value is StoredEntry {
  return typeof value === 'object' && value !== null && typeof (value as StoredEntry).value === 'string';
}

function isLive(entry: StoredEntry): boolean {
  return entry.expiresAt === undefined || entry.expiresAt > Date.now();
}

function earlier(first: number | undefined, second: number): number {
  return first === undefined ? second : Math.min(first, second);
}

function sweepTimeFor(expiresAt: number): number {
  return Math.ceil(expiresAt / SWEEP_INTERVAL_MS) * SWEEP_INTERVAL_MS;
}

/** A `StorageAdapter` over a Durable Object's own storage. Runs inside the Durable Object. */
export class DurableObjectStorageAdapter extends BaseStorageAdapter {
  protected readonly backendName = BACKEND;

  private alarmUpdates: Promise<void> = Promise.resolve();
  private callQueue: Promise<unknown> = Promise.resolve();
  private unfinishedSweep?: UnfinishedSweep;

  constructor(private readonly storage: DurableObjectKeyValueStorage) {
    super();
    this.connected = true;
  }

  async connect(): Promise<void> {
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
  }

  async ping(): Promise<boolean> {
    return this.connected;
  }

  /**
   * Runs `operation` after every call queued before it, so a read and the write it decides on are never split by
   * another call, also where no input gate holds the next request back.
   */
  exclusive<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = this.callQueue.then(operation);
    this.callQueue = result.catch(() => undefined);
    return result;
  }

  /** Writes an entry and makes sure the alarm fires within a minute after it expires. */
  private async write(key: string, entry: StoredEntry): Promise<void> {
    await this.storage.put(key, entry);
    if (entry.expiresAt === undefined) return;
    const sweep = this.unfinishedSweep;
    if (sweep) sweep.nextExpiry = earlier(sweep.nextExpiry, entry.expiresAt);
    await this.scheduleSweep(sweepTimeFor(entry.expiresAt));
  }

  /**
   * One alarm read-and-set at a time, so a later time never replaces an earlier one written in parallel. The sweep
   * passes `replace`: it knows the earliest expiry left, and the alarm it runs from has passed.
   */
  private scheduleSweep(time: number, replace = false): Promise<void> {
    const { getAlarm, setAlarm } = this.storage;
    if (!getAlarm || !setAlarm) return Promise.resolve();
    const update = this.alarmUpdates.then(async () => {
      const scheduled = replace ? null : await getAlarm.call(this.storage);
      if (scheduled === null || time < scheduled) await setAlarm.call(this.storage, time);
    });
    this.alarmUpdates = update.catch(() => undefined);
    return update;
  }

  /**
   * Deletes the expired ones of the next {@link ENTRIES_PER_ALARM} entries. Runs from the alarm, which it sets at once
   * while entries are left to read, so the calls that wait get their turn, and else for the earliest expiry left.
   */
  async sweepExpired(): Promise<void> {
    const after = this.unfinishedSweep?.after;
    const entries = await this.storage.list({
      limit: ENTRIES_PER_ALARM,
      ...(after !== undefined && { startAfter: after }),
    });
    let nextExpiry = this.unfinishedSweep?.nextExpiry;
    for (const [key, stored] of entries) {
      if (!isStoredEntry(stored) || stored.expiresAt === undefined) continue;
      if (!isLive(stored)) await this.storage.delete(key);
      else nextExpiry = earlier(nextExpiry, stored.expiresAt);
    }
    const lastKey = [...entries.keys()].at(-1);
    if (lastKey !== undefined && entries.size >= ENTRIES_PER_ALARM) {
      this.unfinishedSweep = { after: lastKey, nextExpiry };
      await this.scheduleSweep(Date.now() + NEXT_ALARM_MS, true);
      return;
    }
    this.unfinishedSweep = undefined;
    if (nextExpiry === undefined) return;
    await this.scheduleSweep(sweepTimeFor(Math.max(nextExpiry, Date.now() + NEXT_ALARM_MS)), true);
  }

  private async liveEntry(key: string): Promise<StoredEntry | undefined> {
    const stored = await this.storage.get(key);
    if (!isStoredEntry(stored)) return undefined;
    if (isLive(stored)) return stored;
    await this.storage.delete(key);
    return undefined;
  }

  async get(key: string): Promise<string | null> {
    this.ensureConnected();
    return (await this.liveEntry(key))?.value ?? null;
  }

  protected async doSet(key: string, value: string, options?: SetOptions): Promise<void> {
    if (options?.ifNotExists || options?.ifExists) {
      const exists = (await this.liveEntry(key)) !== undefined;
      if (options.ifNotExists && exists) return;
      if (options.ifExists && !exists) return;
    }
    const expiresAt = options?.ttlSeconds ? Date.now() + options.ttlSeconds * 1000 : undefined;
    await this.write(key, expiresAt === undefined ? { value } : { value, expiresAt });
  }

  async delete(key: string): Promise<boolean> {
    this.ensureConnected();
    if (!(await this.liveEntry(key))) return false;
    return this.storage.delete(key);
  }

  async exists(key: string): Promise<boolean> {
    this.ensureConnected();
    return (await this.liveEntry(key)) !== undefined;
  }

  async expire(key: string, ttlSeconds: number): Promise<boolean> {
    this.ensureConnected();
    this.validateSetOptions({ ttlSeconds });
    const entry = await this.liveEntry(key);
    if (!entry) return false;
    await this.write(key, { value: entry.value, expiresAt: Date.now() + ttlSeconds * 1000 });
    return true;
  }

  async ttl(key: string): Promise<number | null> {
    this.ensureConnected();
    const entry = await this.liveEntry(key);
    if (!entry) return null;
    if (entry.expiresAt === undefined) return -1;
    return Math.ceil((entry.expiresAt - Date.now()) / 1000);
  }

  async keys(pattern = '*'): Promise<string[]> {
    this.ensureConnected();
    const matches = createGlobMatcher(pattern);
    const prefix = literalPrefixOf(pattern);
    const result: string[] = [];
    for (const [key, stored] of await this.storage.list(prefix ? { prefix } : undefined)) {
      if (!isStoredEntry(stored)) continue;
      if (!isLive(stored)) {
        await this.storage.delete(key);
        continue;
      }
      if (matches(key)) result.push(key);
    }
    return result;
  }

  async incr(key: string): Promise<number> {
    return this.incrBy(key, 1);
  }

  async decr(key: string): Promise<number> {
    return this.incrBy(key, -1);
  }

  async incrBy(key: string, amount: number): Promise<number> {
    this.ensureConnected();
    const entry = await this.liveEntry(key);
    if (entry && !/^-?\d+$/.test(entry.value))
      throw new StorageOperationError('incrBy', key, 'Value is not an integer');
    const next = (entry ? Number(entry.value) : 0) + amount;
    const kept: StoredEntry = { value: String(next) };
    if (entry?.expiresAt !== undefined) kept.expiresAt = entry.expiresAt;
    await this.write(key, kept);
    return next;
  }

  override async deleteIfEquals(key: string, expectedValue: string): Promise<boolean> {
    this.ensureConnected();
    const entry = await this.liveEntry(key);
    if (entry?.value !== expectedValue) return false;
    await this.storage.delete(key);
    return true;
  }

  override async expireIfEquals(key: string, expectedValue: string, ttlSeconds: number): Promise<boolean> {
    this.ensureConnected();
    const entry = await this.liveEntry(key);
    if (entry?.value !== expectedValue) return false;
    return this.expire(key, ttlSeconds);
  }

  override async setIfEquals(
    key: string,
    expectedValue: string,
    value: string,
    options?: CompareAndSetOptions,
  ): Promise<boolean> {
    this.ensureConnected();
    this.validateSetOptions(options);
    const entry = await this.liveEntry(key);
    if (entry?.value !== expectedValue) return false;
    const ttlSeconds = options?.ttlSeconds;
    await this.write(key, ttlSeconds === undefined ? { value } : { value, expiresAt: Date.now() + ttlSeconds * 1000 });
    return true;
  }

  async setIfAbsent(key: string, value: string, options?: CompareAndSetOptions): Promise<boolean> {
    this.ensureConnected();
    this.validateSetOptions(options);
    if (await this.liveEntry(key)) return false;
    const ttlSeconds = options?.ttlSeconds;
    await this.write(key, ttlSeconds === undefined ? { value } : { value, expiresAt: Date.now() + ttlSeconds * 1000 });
    return true;
  }
}

function errorResponse(status: number, name: string, message: string): Response {
  return Response.json({ error: { name, message } }, { status });
}

/** Answers one call of a {@link CloudflareDurableObjectStorageAdapter}, in the Durable Object's `fetch`. */
export async function serveDurableObjectStorageCall(
  adapter: DurableObjectStorageAdapter,
  request: Request,
): Promise<Response> {
  let call: { op?: unknown; args?: unknown };
  try {
    call = (await request.json()) as { op?: unknown; args?: unknown };
  } catch {
    return errorResponse(400, 'TypeError', 'The store call is not JSON.');
  }
  const operation = call.op as StoreOperation;
  if (!DURABLE_OBJECT_STORE_OPERATIONS.includes(operation) || !Array.isArray(call.args)) {
    return errorResponse(400, 'TypeError', `Unknown store call: ${String(call.op)}`);
  }
  try {
    const method = adapter[operation] as (...args: unknown[]) => Promise<unknown>;
    // JSON carries an omitted argument as null; the adapter's defaults expect undefined.
    const args = call.args.map((argument) => (argument === null ? undefined : argument));
    const result = await adapter.exclusive(() => method.apply(adapter, args));
    return Response.json({ result: result === undefined ? null : result });
  } catch (error) {
    const { name, message } = error instanceof Error ? error : new Error(String(error));
    return errorResponse(500, name, message);
  }
}

/** Raised on the Worker side for a call the Durable Object store refused. */
export class DurableObjectStoreCallError extends Error {
  constructor(operation: string, name: string, message: string, store = 'Durable Object store') {
    super(`${store} ${operation} failed (${name}): ${message}`);
    this.name = 'DurableObjectStoreCallError';
  }
}

function isDurableObjectNamespace(value: unknown): value is CloudflareDurableObjectNamespace {
  const candidate = value as Partial<CloudflareDurableObjectNamespace> | undefined;
  return typeof candidate?.idFromName === 'function' && typeof candidate.get === 'function';
}

/**
 * The Worker side of a Durable Object store (`type: 'cloudflare-durable-object'`): a `StorageAdapter` whose calls run
 * in the instance `name` of the namespace given, or of the Worker's binding (default `FRONTMCP_STORE`).
 */
export class CloudflareDurableObjectStorageAdapter implements StorageAdapter {
  private readonly boundNamespace?: CloudflareDurableObjectNamespace;
  protected readonly binding: string;
  private readonly instanceName: string;

  constructor(options: CloudflareDurableObjectAdapterOptions = {}) {
    this.boundNamespace = options.namespace;
    this.binding = options.binding ?? DEFAULT_DURABLE_OBJECT_STORE_BINDING;
    this.instanceName = options.name ?? DEFAULT_DURABLE_OBJECT_STORE_NAME;
  }

  /** The error for a call the instance refused; a subclass may raise its own. */
  protected callError(operation: string, name: string, message: string): Error {
    return new DurableObjectStoreCallError(operation, name, message);
  }

  /** The value of the binding in the Worker's `env`; a subclass may read another `env`. */
  protected bindingValue(): unknown {
    return workerBinding(this.binding);
  }

  private durableObjectNamespace(): CloudflareDurableObjectNamespace {
    return (
      this.boundNamespace ??
      checkedBinding(
        this.bindingValue(),
        this.binding,
        BACKEND,
        '[[durable_objects.bindings]]',
        isDurableObjectNamespace,
      )
    );
  }

  async connect(): Promise<void> {
    return undefined;
  }

  async disconnect(): Promise<void> {
    return undefined;
  }

  async ping(): Promise<boolean> {
    return this.boundNamespace !== undefined || isDurableObjectNamespace(this.bindingValue());
  }

  private async call<Result>(operation: StoreOperation, ...args: unknown[]): Promise<Result> {
    const namespace = this.durableObjectNamespace();
    const stub = namespace.get(namespace.idFromName(this.instanceName));
    const response = await stub.fetch(
      new Request(STORE_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: operation, args }),
      }),
    );
    const body = (await response.json()) as { result?: Result; error?: { name: string; message: string } };
    if (body.error) throw this.callError(operation, body.error.name, body.error.message);
    return body.result as Result;
  }

  get(key: string): Promise<string | null> {
    return this.call('get', key);
  }

  set(key: string, value: string, options?: SetOptions): Promise<void> {
    return this.call('set', key, value, options);
  }

  delete(key: string): Promise<boolean> {
    return this.call('delete', key);
  }

  exists(key: string): Promise<boolean> {
    return this.call('exists', key);
  }

  mget(keys: string[]): Promise<(string | null)[]> {
    return this.call('mget', keys);
  }

  mset(entries: SetEntry[]): Promise<void> {
    return this.call('mset', entries);
  }

  mdelete(keys: string[]): Promise<number> {
    return this.call('mdelete', keys);
  }

  expire(key: string, ttlSeconds: number): Promise<boolean> {
    return this.call('expire', key, ttlSeconds);
  }

  extendTtl(key: string, ttlSeconds: number): Promise<boolean> {
    return this.call('extendTtl', key, ttlSeconds);
  }

  ttl(key: string): Promise<number | null> {
    return this.call('ttl', key);
  }

  keys(pattern?: string): Promise<string[]> {
    return this.call('keys', pattern);
  }

  count(pattern?: string): Promise<number> {
    return this.call('count', pattern);
  }

  incr(key: string): Promise<number> {
    return this.call('incr', key);
  }

  decr(key: string): Promise<number> {
    return this.call('decr', key);
  }

  incrBy(key: string, amount: number): Promise<number> {
    return this.call('incrBy', key, amount);
  }

  deleteIfEquals(key: string, expectedValue: string): Promise<boolean> {
    return this.call('deleteIfEquals', key, expectedValue);
  }

  expireIfEquals(key: string, expectedValue: string, ttlSeconds: number): Promise<boolean> {
    return this.call('expireIfEquals', key, expectedValue, ttlSeconds);
  }

  setIfEquals(key: string, expectedValue: string, value: string, options?: CompareAndSetOptions): Promise<boolean> {
    return options === undefined
      ? this.call('setIfEquals', key, expectedValue, value)
      : this.call('setIfEquals', key, expectedValue, value, options);
  }

  setIfAbsent(key: string, value: string, options?: CompareAndSetOptions): Promise<boolean> {
    return options === undefined ? this.call('setIfAbsent', key, value) : this.call('setIfAbsent', key, value, options);
  }

  supportsPubSub(): boolean {
    return false;
  }

  async publish(_channel: string, _message: string): Promise<number> {
    throw new StorageNotSupportedError('publish', BACKEND);
  }

  async subscribe(_channel: string, _handler: MessageHandler): Promise<Unsubscribe> {
    throw new StorageNotSupportedError('subscribe', BACKEND);
  }
}
