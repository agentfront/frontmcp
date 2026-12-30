/**
 * A Durable Object that keeps `local` and `remote` auth's pending sign-ins,
 * authorization codes and refresh tokens, so every isolate of a Worker reads
 * the same rows (#1620). One instance serves every request, so its storage is
 * strongly consistent and a compare-and-delete (a single-use code) is atomic.
 *
 * The Worker side is a `StorageAdapter` that forwards each call to that
 * instance; the instance runs it on its own `state.storage`.
 */
import {
  BaseStorageAdapter,
  createGlobMatcher,
  StorageNotSupportedError,
  StorageOperationError,
  type MessageHandler,
  type SetEntry,
  type SetOptions,
  type StorageAdapter,
  type Unsubscribe,
} from '@frontmcp/utils';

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

/** Minimal structural view of a Cloudflare `DurableObjectNamespace`. */
interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

interface StoredEntry {
  value: string;
  expiresAt?: number;
}

/** How many entries are read at once: the storage of a Durable Object can hold more than its memory. */
const PAGE_ENTRIES = 100;
/** The shortest time between two clean-ups, each of which reads one page, so that they stay a small part of all reads. */
const SWEEP_INTERVAL_MS = 60_000;
/** After a clean-up in several pages, the longest wait for the next: an entry written meanwhile may lie behind it. */
const LONG_SWEEP_INTERVAL_MS = 60 * 60_000;
/** Where the clean-up of the next alarm goes on. It is no {@link StoredEntry}, so no key lists it. */
const SWEEP_CURSOR_KEY = '__frontmcp_sweep__';

interface SweepCursor {
  after: string;
  nextExpiry?: number;
}

/** The single instance every isolate addresses. */
const AUTH_STORE_INSTANCE = 'frontmcp-auth-store';

const AUTH_STORE_URL = 'https://frontmcp-auth-store.internal/';

const REMOTE_OPERATIONS = [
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
] as const;

type RemoteOperation = (typeof REMOTE_OPERATIONS)[number];

function isStoredEntry(value: unknown): value is StoredEntry {
  return typeof value === 'object' && value !== null && typeof (value as StoredEntry).value === 'string';
}

function isLive(entry: StoredEntry): boolean {
  return entry.expiresAt === undefined || entry.expiresAt > Date.now();
}

/** A `StorageAdapter` over a Durable Object's own storage. Runs inside the Durable Object. */
export class DurableObjectStorageAdapter extends BaseStorageAdapter {
  protected readonly backendName = 'durable-object';

  private alarmUpdates: Promise<void> = Promise.resolve();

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

  /** Writes an entry and makes sure the alarm fires once it expired. */
  private async write(key: string, entry: StoredEntry): Promise<void> {
    await this.storage.put(key, entry);
    if (entry.expiresAt !== undefined) await this.scheduleSweep(entry.expiresAt);
  }

  /**
   * One alarm read-and-set at a time, so a later expiry never replaces an earlier one written in parallel. The sweep
   * passes `replace`: it knows the earliest expiry left, and the alarm it runs from has passed.
   */
  private scheduleSweep(expiresAt: number, replace = false): Promise<void> {
    const { getAlarm, setAlarm } = this.storage;
    if (!getAlarm || !setAlarm) return Promise.resolve();
    const update = this.alarmUpdates.then(async () => {
      const scheduled = replace ? null : await getAlarm.call(this.storage);
      const sweepAt = Math.max(expiresAt, Date.now() + SWEEP_INTERVAL_MS);
      if (scheduled === null || sweepAt < scheduled) await setAlarm.call(this.storage, sweepAt);
    });
    this.alarmUpdates = update.catch(() => undefined);
    return update;
  }

  /**
   * Deletes the expired entries of one page and re-arms the alarm: for the next page, or after the last one for the
   * earliest expiry left. Runs from the alarm.
   */
  async sweepExpired(): Promise<void> {
    const cursor = (await this.storage.get(SWEEP_CURSOR_KEY)) as SweepCursor | undefined;
    let nextExpiry = cursor?.nextExpiry;
    const page = await this.storage.list({ limit: PAGE_ENTRIES, ...(cursor && { startAfter: cursor.after }) });
    for (const [key, stored] of page) {
      if (!isStoredEntry(stored) || stored.expiresAt === undefined) continue;
      if (!isLive(stored)) await this.storage.delete(key);
      else nextExpiry = Math.min(nextExpiry ?? stored.expiresAt, stored.expiresAt);
    }
    const after = [...page.keys()].at(-1);
    if (page.size === PAGE_ENTRIES && after !== undefined) {
      await this.storage.put(SWEEP_CURSOR_KEY, { after, nextExpiry } satisfies SweepCursor);
      await this.scheduleSweep(Date.now(), true);
      return;
    }
    if (cursor) {
      await this.storage.delete(SWEEP_CURSOR_KEY);
      nextExpiry = Math.min(nextExpiry ?? Infinity, Date.now() + LONG_SWEEP_INTERVAL_MS);
    }
    if (nextExpiry !== undefined) await this.scheduleSweep(nextExpiry, true);
  }

  /** The entries whose key starts with `prefix`, read page by page. */
  private async *storedEntries(prefix: string): AsyncGenerator<[key: string, entry: StoredEntry]> {
    let after: string | undefined;
    for (;;) {
      const page = await this.storage.list({
        limit: PAGE_ENTRIES,
        ...(prefix && { prefix }),
        ...(after !== undefined && { startAfter: after }),
      });
      const last = [...page.keys()].at(-1);
      if (last === undefined || last === after) return;
      for (const [key, stored] of page) if (isStoredEntry(stored)) yield [key, stored];
      if (page.size < PAGE_ENTRIES) return;
      after = last;
    }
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
    const result: string[] = [];
    const [literalPrefix] = pattern.split(/[*?[\\]/, 1);
    for await (const [key, stored] of this.storedEntries(literalPrefix)) {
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
    const current = entry ? Number(entry.value) : 0;
    const next = current + amount;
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

  override async setIfEquals(key: string, expectedValue: string, value: string): Promise<boolean> {
    this.ensureConnected();
    const entry = await this.liveEntry(key);
    if (entry?.value !== expectedValue) return false;
    await this.write(key, { value });
    return true;
  }
}

/**
 * The Durable Object class of the auth store. Export it from the Worker entry and
 * bind it in `wrangler.toml`; `frontmcp build --target cloudflare` does both for
 * `deployments[].authStore`.
 */
export class AuthStoreDurableObject {
  readonly #adapter: DurableObjectStorageAdapter;

  constructor(state: unknown, _env?: unknown) {
    const storage = (state as { storage?: DurableObjectKeyValueStorage } | undefined)?.storage;
    if (!storage) throw new Error('AuthStoreDurableObject: the Durable Object state has no storage.');
    this.#adapter = new DurableObjectStorageAdapter(storage);
  }

  /** The Durable Object alarm: drops expired pending sign-ins, codes and refresh tokens. */
  alarm(): Promise<void> {
    return this.#adapter.sweepExpired();
  }

  async fetch(request: Request): Promise<Response> {
    let call: { op?: unknown; args?: unknown };
    try {
      call = (await request.json()) as { op?: unknown; args?: unknown };
    } catch {
      return Response.json(
        { error: { name: 'TypeError', message: 'The auth store call is not JSON.' } },
        { status: 400 },
      );
    }
    const operation = call.op as RemoteOperation;
    if (!REMOTE_OPERATIONS.includes(operation) || !Array.isArray(call.args)) {
      return Response.json(
        { error: { name: 'TypeError', message: `Unknown auth store call: ${String(call.op)}` } },
        { status: 400 },
      );
    }
    try {
      const method = this.#adapter[operation] as (...args: unknown[]) => Promise<unknown>;
      // JSON carries an omitted argument as null; the adapter's defaults expect undefined.
      const args = call.args.map((argument) => (argument === null ? undefined : argument));
      const result = await method.apply(this.#adapter, args);
      return Response.json({ result: result === undefined ? null : result });
    } catch (error) {
      const { name, message } = error instanceof Error ? error : new Error(String(error));
      return Response.json({ error: { name, message } }, { status: 500 });
    }
  }
}

/** Raised on the Worker side for a call the auth store Durable Object refused. */
export class AuthStoreCallError extends Error {
  constructor(operation: string, name: string, message: string) {
    super(`Auth store ${operation} failed (${name}): ${message}`);
    this.name = 'AuthStoreCallError';
  }
}

/**
 * The Worker side of the auth store: a `StorageAdapter` whose calls run in the auth store
 * Durable Object reached through `binding`. `resolveEnv()` returns the Worker `env` the
 * binding is read from; a call fails when the binding is missing.
 */
export class DurableObjectStorageClient implements StorageAdapter {
  constructor(
    private readonly binding: string,
    private readonly resolveEnv: () => unknown,
  ) {}

  async connect(): Promise<void> {
    return undefined;
  }

  async disconnect(): Promise<void> {
    return undefined;
  }

  async ping(): Promise<boolean> {
    return this.durableObjectNamespace() !== undefined;
  }

  private durableObjectNamespace(): DurableObjectNamespaceLike | undefined {
    const candidate = (this.resolveEnv() as Record<string, unknown> | undefined)?.[this.binding] as
      | Partial<DurableObjectNamespaceLike>
      | undefined;
    if (typeof candidate?.idFromName !== 'function' || typeof candidate.get !== 'function') return undefined;
    return candidate as DurableObjectNamespaceLike;
  }

  private async call<Result>(operation: RemoteOperation, ...args: unknown[]): Promise<Result> {
    const namespace = this.durableObjectNamespace();
    if (!namespace) {
      throw new Error(
        `Auth store: the Durable Object binding "${this.binding}" is not bound. Add it to wrangler.toml ` +
          '([[durable_objects.bindings]] and a migration), as `frontmcp build --target cloudflare` does for deployments[].authStore.',
      );
    }
    const stub = namespace.get(namespace.idFromName(AUTH_STORE_INSTANCE));
    const response = await stub.fetch(
      new Request(AUTH_STORE_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: operation, args }),
      }),
    );
    const body = (await response.json()) as { result?: Result; error?: { name: string; message: string } };
    if (body.error) throw new AuthStoreCallError(operation, body.error.name, body.error.message);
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

  setIfEquals(key: string, expectedValue: string, value: string): Promise<boolean> {
    return this.call('setIfEquals', key, expectedValue, value);
  }

  supportsPubSub(): boolean {
    return false;
  }

  async publish(_channel: string, _message: string): Promise<number> {
    throw new StorageNotSupportedError('publish', 'durable-object');
  }

  async subscribe(_channel: string, _handler: MessageHandler): Promise<Unsubscribe> {
    throw new StorageNotSupportedError('subscribe', 'durable-object');
  }
}
