/**
 * Cloudflare D1 storage adapter: keys, values and expiry times in one table of a D1 database.
 *
 * Every operation is one SQL statement, which D1 runs on the database's primary, so a read sees every write before it
 * and the conditional operations (`ifNotExists`, `incrBy`, `deleteIfEquals`, `expireIfEquals`, `setIfEquals`) are
 * atomic. Expired rows are skipped when read, and a write deletes some of them, once a minute per isolate, or with each
 * write while many are left. No pub/sub.
 */
import { StorageConfigError, StorageOperationError } from '../errors';
import type {
  CloudflareD1AdapterOptions,
  CloudflareD1Database,
  CloudflareD1PreparedStatement,
  CompareAndSetOptions,
  SetOptions,
} from '../types';
import { createGlobMatcher, literalPrefixOf } from '../utils/pattern';
import { BaseStorageAdapter } from './base';
import { DEFAULT_D1_BINDING, requireWorkerBinding } from './cloudflare-bindings';

const DEFAULT_TABLE = 'frontmcp_kv';

const TABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

const SWEEP_INTERVAL_MS = 60_000;

/** The most rows one sweep deletes, so it stays short. While it finds that many, the next write goes on with it. */
const ROWS_PER_SWEEP = 1_000;

/** How long a write waits for the sweep after it: its own row is written, so its answer must not depend on the sweep. */
const SWEEP_WAIT_MS = 1_000;

/** When this isolate last deleted the expired rows of each table of a database, whichever store of it did. */
const lastSweeps = new WeakMap<CloudflareD1Database, Map<string, number>>();

const KEYS_PER_STATEMENT = 50;

const LIVE = '(expires_at IS NULL OR expires_at > ?)';

const LAST_CODE_POINT = 0x10ffff;
const LAST_BEFORE_SURROGATES = 0xd7ff;
const FIRST_AFTER_SURROGATES = 0xe000;

/** The first text after all that start with `prefix`, in D1's order, UTF-8 bytes; undefined if they are the last. */
function afterPrefix(prefix: string): string | undefined {
  const codePoints = [...prefix].map((character) => character.codePointAt(0) ?? 0);
  while (codePoints.at(-1) === LAST_CODE_POINT) codePoints.pop();
  const last = codePoints.pop();
  if (last === undefined) return undefined;
  return String.fromCodePoint(...codePoints, last === LAST_BEFORE_SURROGATES ? FIRST_AFTER_SURROGATES : last + 1);
}

function isD1Database(value: unknown): value is CloudflareD1Database {
  const candidate = value as Partial<CloudflareD1Database> | undefined;
  return typeof candidate?.prepare === 'function' && typeof candidate.batch === 'function';
}

function chunks<Item>(items: readonly Item[], size: number): Item[][] {
  const result: Item[][] = [];
  for (let start = 0; start < items.length; start += size) result.push(items.slice(start, start + size));
  return result;
}

export class CloudflareD1StorageAdapter extends BaseStorageAdapter {
  protected readonly backendName = 'cloudflare-d1';

  private readonly boundDatabase?: CloudflareD1Database;
  private readonly binding: string;
  private readonly table: string;
  private readonly expiresAtIndex: string;
  private readonly keyPrefix: string;
  private readonly tablesCreated = new WeakSet<CloudflareD1Database>();

  constructor(options: CloudflareD1AdapterOptions = {}) {
    super();
    const table = options.table ?? DEFAULT_TABLE;
    if (!TABLE_NAME.test(table)) {
      throw new StorageConfigError(
        'cloudflare-d1',
        `table "${table}" must start with a letter or underscore and hold only letters, digits and underscores`,
      );
    }
    this.boundDatabase = options.database;
    this.binding = options.binding ?? DEFAULT_D1_BINDING;
    this.table = `"${table}"`;
    this.expiresAtIndex = `"${table}_expires_at"`;
    this.keyPrefix = options.keyPrefix ?? '';
  }

  async connect(): Promise<void> {
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
  }

  async ping(): Promise<boolean> {
    if (!this.connected) return false;
    try {
      await (await this.database()).prepare('SELECT 1').first();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The database given, else the Worker's binding, with the table created on first use. Concurrent first calls each
   * create it (`IF NOT EXISTS`) rather than share one promise: a Worker cancels a request's I/O when the request ends,
   * so a promise another request started may never settle.
   */
  private async database(): Promise<CloudflareD1Database> {
    const database =
      this.boundDatabase ?? requireWorkerBinding(this.binding, this.backendName, '[[d1_databases]]', isD1Database);
    if (!this.tablesCreated.has(database)) {
      await this.createTable(database);
      this.tablesCreated.add(database);
    }
    return database;
  }

  private async createTable(database: CloudflareD1Database): Promise<void> {
    await database
      .prepare(
        `CREATE TABLE IF NOT EXISTS ${this.table} (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, expires_at INTEGER) WITHOUT ROWID`,
      )
      .run();
    await database.prepare(`CREATE INDEX IF NOT EXISTS ${this.expiresAtIndex} ON ${this.table} (expires_at)`).run();
  }

  private async statement(sql: string, ...values: unknown[]): Promise<CloudflareD1PreparedStatement> {
    this.ensureConnected();
    return (await this.database()).prepare(sql).bind(...values);
  }

  private async changed(sql: string, ...values: unknown[]): Promise<number> {
    const result = await (await this.statement(sql, ...values)).run();
    await this.waitForSweep();
    return result.meta.changes ?? 0;
  }

  /** Waits for a due sweep, which a Worker may stop when the request ends, but for {@link SWEEP_WAIT_MS} at most. */
  private async waitForSweep(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waitedEnough = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SWEEP_WAIT_MS);
    });
    await Promise.race([this.sweepExpired().catch(() => undefined), waitedEnough]);
    clearTimeout(timer);
  }

  /** Deletes expired rows; a failure waits for the next sweep, as reads skip them. */
  private async sweepExpired(): Promise<void> {
    const database = await this.database();
    const sweeps = lastSweeps.get(database) ?? new Map<string, number>();
    lastSweeps.set(database, sweeps);
    const now = Date.now();
    if (now - (sweeps.get(this.table) ?? 0) < SWEEP_INTERVAL_MS) return;
    sweeps.set(this.table, now);
    const expired = `SELECT key FROM ${this.table} WHERE expires_at IS NOT NULL AND expires_at <= ? LIMIT ?`;
    const deletion = `DELETE FROM ${this.table} WHERE key IN (${expired})`;
    const { meta } = await database.prepare(deletion).bind(now, ROWS_PER_SWEEP).run();
    if ((meta.changes ?? 0) >= ROWS_PER_SWEEP) sweeps.delete(this.table);
  }

  private expiresAt(ttlSeconds: number | undefined): number | null {
    return ttlSeconds === undefined ? null : Date.now() + ttlSeconds * 1000;
  }

  async get(key: string): Promise<string | null> {
    const row = await (
      await this.statement(`SELECT value FROM ${this.table} WHERE key = ? AND ${LIVE}`, this.prefixKey(key), Date.now())
    ).first<{ value: string }>();
    return row?.value ?? null;
  }

  protected async doSet(key: string, value: string, options?: SetOptions): Promise<void> {
    const prefixed = this.prefixKey(key);
    const expiresAt = this.expiresAt(options?.ttlSeconds);
    const now = Date.now();
    if (options?.ifExists) {
      await this.changed(
        `UPDATE ${this.table} SET value = ?, expires_at = ? WHERE key = ? AND ${LIVE}`,
        value,
        expiresAt,
        prefixed,
        now,
      );
      return;
    }
    const upsert =
      `INSERT INTO ${this.table} (key, value, expires_at) VALUES (?, ?, ?) ` +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at';
    if (options?.ifNotExists) {
      await this.changed(`${upsert} WHERE expires_at IS NOT NULL AND expires_at <= ?`, prefixed, value, expiresAt, now);
    } else {
      await this.changed(upsert, prefixed, value, expiresAt);
    }
  }

  async delete(key: string): Promise<boolean> {
    return (
      (await this.changed(`DELETE FROM ${this.table} WHERE key = ? AND ${LIVE}`, this.prefixKey(key), Date.now())) > 0
    );
  }

  async exists(key: string): Promise<boolean> {
    return (await this.get(key)) !== null;
  }

  override async mget(keys: string[]): Promise<(string | null)[]> {
    this.ensureConnected();
    const found = new Map<string, string>();
    for (const group of chunks(
      keys.map((key) => this.prefixKey(key)),
      KEYS_PER_STATEMENT,
    )) {
      const placeholders = group.map(() => '?').join(', ');
      const { results } = await (
        await this.statement(
          `SELECT key, value FROM ${this.table} WHERE key IN (${placeholders}) AND ${LIVE}`,
          ...group,
          Date.now(),
        )
      ).all<{ key: string; value: string }>();
      for (const row of results) found.set(row.key, row.value);
    }
    return keys.map((key) => found.get(this.prefixKey(key)) ?? null);
  }

  override async mdelete(keys: string[]): Promise<number> {
    this.ensureConnected();
    let deleted = 0;
    for (const group of chunks(
      keys.map((key) => this.prefixKey(key)),
      KEYS_PER_STATEMENT,
    )) {
      const placeholders = group.map(() => '?').join(', ');
      deleted += await this.changed(
        `DELETE FROM ${this.table} WHERE key IN (${placeholders}) AND ${LIVE}`,
        ...group,
        Date.now(),
      );
    }
    return deleted;
  }

  async expire(key: string, ttlSeconds: number): Promise<boolean> {
    this.validateSetOptions({ ttlSeconds });
    return (
      (await this.changed(
        `UPDATE ${this.table} SET expires_at = ? WHERE key = ? AND ${LIVE}`,
        this.expiresAt(ttlSeconds),
        this.prefixKey(key),
        Date.now(),
      )) > 0
    );
  }

  override async extendTtl(key: string, ttlSeconds: number): Promise<boolean> {
    this.validateSetOptions({ ttlSeconds });
    const expiresAt = this.expiresAt(ttlSeconds);
    return (
      (await this.changed(
        `UPDATE ${this.table} SET expires_at = ? WHERE key = ? AND ${LIVE} AND (expires_at IS NULL OR expires_at < ?)`,
        expiresAt,
        this.prefixKey(key),
        Date.now(),
        expiresAt,
      )) > 0
    );
  }

  async ttl(key: string): Promise<number | null> {
    const now = Date.now();
    const row = await (
      await this.statement(`SELECT expires_at FROM ${this.table} WHERE key = ? AND ${LIVE}`, this.prefixKey(key), now)
    ).first<{ expires_at: number | null }>();
    if (!row) return null;
    if (row.expires_at === null) return -1;
    return Math.ceil((Number(row.expires_at) - now) / 1000);
  }

  async keys(pattern = '*'): Promise<string[]> {
    const prefixedPattern = this.prefixKey(pattern);
    const listPrefix = literalPrefixOf(prefixedPattern);
    const matches = createGlobMatcher(prefixedPattern);
    const end = afterPrefix(listPrefix);
    const [range, bounds] =
      end === undefined ? ['key >= ?', [listPrefix]] : ['key >= ? AND key < ?', [listPrefix, end]];
    const { results } = await (
      await this.statement(`SELECT key FROM ${this.table} WHERE ${range} AND ${LIVE}`, ...bounds, Date.now())
    ).all<{ key: string }>();
    return results.filter(({ key }) => matches(key)).map(({ key }) => key.slice(this.keyPrefix.length));
  }

  async incr(key: string): Promise<number> {
    return this.incrBy(key, 1);
  }

  async decr(key: string): Promise<number> {
    return this.incrBy(key, -1);
  }

  async incrBy(key: string, amount: number): Promise<number> {
    if (!Number.isSafeInteger(amount)) {
      throw new StorageOperationError('incrBy', key, `amount must be an integer, got ${amount}`);
    }
    const expired = 'expires_at IS NOT NULL AND expires_at <= ?3';
    const row = await (
      await this.statement(
        `INSERT INTO ${this.table} (key, value, expires_at) VALUES (?1, CAST(CAST(?2 AS INTEGER) AS TEXT), NULL) ` +
          `ON CONFLICT(key) DO UPDATE SET ` +
          `value = CASE WHEN ${expired} THEN CAST(CAST(?2 AS INTEGER) AS TEXT) ` +
          `ELSE CAST(CAST(value AS INTEGER) + CAST(?2 AS INTEGER) AS TEXT) END, ` +
          `expires_at = CASE WHEN ${expired} THEN NULL ELSE expires_at END ` +
          `WHERE (${expired}) OR CAST(CAST(value AS INTEGER) AS TEXT) = value ` +
          'RETURNING value',
        this.prefixKey(key),
        String(amount),
        Date.now(),
      )
    ).first<{ value: string }>();
    if (!row) throw new StorageOperationError('incrBy', key, 'Value is not an integer');
    return Number(row.value);
  }

  override async deleteIfEquals(key: string, expectedValue: string): Promise<boolean> {
    return (
      (await this.changed(
        `DELETE FROM ${this.table} WHERE key = ? AND value = ? AND ${LIVE}`,
        this.prefixKey(key),
        expectedValue,
        Date.now(),
      )) > 0
    );
  }

  override async expireIfEquals(key: string, expectedValue: string, ttlSeconds: number): Promise<boolean> {
    this.validateSetOptions({ ttlSeconds });
    return (
      (await this.changed(
        `UPDATE ${this.table} SET expires_at = ? WHERE key = ? AND value = ? AND ${LIVE}`,
        this.expiresAt(ttlSeconds),
        this.prefixKey(key),
        expectedValue,
        Date.now(),
      )) > 0
    );
  }

  override async setIfEquals(
    key: string,
    expectedValue: string,
    value: string,
    options?: CompareAndSetOptions,
  ): Promise<boolean> {
    this.validateSetOptions(options);
    return (
      (await this.changed(
        `UPDATE ${this.table} SET value = ?, expires_at = ? WHERE key = ? AND value = ? AND ${LIVE}`,
        value,
        this.expiresAt(options?.ttlSeconds),
        this.prefixKey(key),
        expectedValue,
        Date.now(),
      )) > 0
    );
  }

  async setIfAbsent(key: string, value: string, options?: CompareAndSetOptions): Promise<boolean> {
    this.validateSetOptions(options);
    const inserted = await this.changed(
      `INSERT INTO ${this.table} (key, value, expires_at) VALUES (?, ?, ?) ` +
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at ' +
        'WHERE expires_at IS NOT NULL AND expires_at <= ?',
      this.prefixKey(key),
      value,
      this.expiresAt(options?.ttlSeconds),
      Date.now(),
    );
    return inserted > 0;
  }

  protected override getPubSubSuggestion(): string {
    return 'Cloudflare D1 has no pub/sub. Use Upstash Redis over HTTP for pub/sub on Workers.';
  }

  private prefixKey(key: string): string {
    return this.keyPrefix + key;
  }
}
