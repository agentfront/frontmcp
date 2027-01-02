/**
 * SQLite Session Store
 *
 * Implements the SessionStore interface using SQLite KV store.
 * Uses key-prefix namespace isolation for session data.
 */

import { EarlierValuesPolicy, randomUUID } from '@frontmcp/utils';

import { SqliteEarlierValueError } from './encryption';
import { SqliteKvStore } from './sqlite-kv.store';
import type { SqliteStorageOptions } from './sqlite.options';

/**
 * Session store interface (matching @frontmcp/sdk SessionStore).
 * Redeclared here to avoid hard dependency on @frontmcp/sdk.
 */
export interface SessionStoreInterface {
  get(sessionId: string): Promise<StoredSessionData | null>;
  set(sessionId: string, session: StoredSessionData, ttlMs?: number): Promise<void>;
  delete(sessionId: string): Promise<void>;
  exists(sessionId: string): Promise<boolean>;
  update(
    sessionId: string,
    change: (session: StoredSessionData) => StoredSessionData,
    ttlMs?: number,
  ): Promise<boolean>;
  allocId(): string;
}

/**
 * Stored session data type.
 * This is a generic JSON-serializable record that matches StoredSession from SDK.
 */
export type StoredSessionData = Record<string, unknown>;

export interface SqliteSessionStoreOptions extends SqliteStorageOptions {
  /** Key prefix for session keys. @default 'mcp:session:' */
  keyPrefix?: string;
  /** Default TTL for sessions in milliseconds. @default 3600000 (1 hour) */
  defaultTtlMs?: number;
}

/**
 * SQLite-backed session store.
 * Stores sessions as JSON in the SQLite KV store with TTL support.
 */
export class SqliteSessionStore implements SessionStoreInterface {
  private kv: SqliteKvStore;
  private keyPrefix: string;
  private defaultTtlMs: number;
  private readonly earlierValues: EarlierValuesPolicy;

  constructor(options: SqliteSessionStoreOptions) {
    const { earlierValues } = options.encryption ?? {};
    this.earlierValues = new EarlierValuesPolicy('SqliteSessionStore', 'encryption.earlierValues', earlierValues);
    this.kv = new SqliteKvStore(options);
    this.keyPrefix = options.keyPrefix ?? 'mcp:session:';
    this.defaultTtlMs = options.defaultTtlMs ?? 3600000;
  }

  private sessionKey(sessionId: string): string {
    return `${this.keyPrefix}${sessionId}`;
  }

  /** A session that a version before 2.0.0 stored encrypted has ended: see `encryption.earlierValues`. */
  async get(sessionId: string): Promise<StoredSessionData | null> {
    try {
      return this.kv.getJSON<StoredSessionData>(this.sessionKey(sessionId));
    } catch (error) {
      if (!(error instanceof SqliteEarlierValueError)) throw error;
      this.earlierValues.warnOfRefusal();
      return null;
    }
  }

  async set(sessionId: string, session: StoredSessionData, ttlMs?: number): Promise<void> {
    this.kv.setJSON(this.sessionKey(sessionId), session, ttlMs ?? this.defaultTtlMs);
  }

  async delete(sessionId: string): Promise<void> {
    this.kv.del(this.sessionKey(sessionId));
  }

  async exists(sessionId: string): Promise<boolean> {
    return this.kv.has(this.sessionKey(sessionId));
  }

  /** Replace a stored session with what `change` makes of it, in one transaction; false when it is not stored. */
  update(
    sessionId: string,
    change: (session: StoredSessionData) => StoredSessionData,
    ttlMs?: number,
  ): Promise<boolean> {
    const changeText = (text: string) => JSON.stringify(change(JSON.parse(text) as StoredSessionData));
    return this.kv.update(this.sessionKey(sessionId), changeText, ttlMs ?? this.defaultTtlMs);
  }

  allocId(): string {
    return randomUUID();
  }

  /**
   * Close the underlying SQLite connection.
   */
  close(): void {
    this.kv.close();
  }

  /**
   * Get the underlying KV store (for testing/advanced use).
   */
  getKvStore(): SqliteKvStore {
    return this.kv;
  }
}
