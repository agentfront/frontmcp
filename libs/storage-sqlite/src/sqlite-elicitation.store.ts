/**
 * SQLite Elicitation Store
 *
 * Implements the ElicitationStore interface using SQLite KV store.
 * Uses Node.js EventEmitter for single-process pub/sub (replaces Redis pub/sub).
 * Suitable for local-only deployments (no distributed pub/sub needed).
 */

import { EventEmitter } from 'node:events';

import { SqliteKvStore } from './sqlite-kv.store';
import type { SqliteStorageOptions } from './sqlite.options';

/**
 * Pending elicitation record.
 * Matches PendingElicitRecord from @frontmcp/sdk.
 */
export interface PendingElicitRecord {
  elicitId: string;
  sessionId: string;
  createdAt: number;
  expiresAt: number;
  message: string;
  mode: string;
  requestedSchema?: Record<string, unknown>;
  questionId?: string;
}

/**
 * Pending fallback record.
 * Matches PendingElicitFallback from @frontmcp/sdk.
 */
export type PendingElicitFallback = Record<string, unknown>;

/**
 * Elicit result type.
 */
export type ElicitResult<T = unknown> = {
  status: string;
  content?: T;
  [key: string]: unknown;
};

/**
 * Resolved elicit result stored for re-invocation.
 */
export type ResolvedElicitResult = Record<string, unknown>;

/**
 * Fallback execution result.
 */
export type FallbackExecutionResult = Record<string, unknown>;

export type ElicitResultCallback<T = unknown> = (result: ElicitResult<T>) => void;
export type FallbackResultCallback = (result: FallbackExecutionResult) => void;
export type ElicitUnsubscribe = () => Promise<void>;

/**
 * The route of a result: its session, with `%` and `:` escaped so the first `:` ends it, then its elicitation.
 */
function resultRoute(sessionId: string, elicitId: string): string {
  return `${sessionId.replace(/%/g, '%25').replace(/:/g, '%3A')}:${elicitId}`;
}

/**
 * The session a result subscription waits in: without it, a result could only be routed by elicitation ID.
 */
function requireSubscriberSession(sessionId: string | undefined): string {
  if (!sessionId) {
    throw new Error(
      'A result subscription needs the session ID the elicitation belongs to; pass it as the third argument',
    );
  }
  return sessionId;
}

export interface SqliteElicitationStoreOptions extends SqliteStorageOptions {
  /** Key prefix for elicitation keys. @default 'mcp:elicit:' */
  keyPrefix?: string;
}

/**
 * Elicitation store interface.
 * Matches ElicitationStore from @frontmcp/sdk.
 */
export interface ElicitationStoreInterface {
  setPending(record: PendingElicitRecord): Promise<void>;
  getPending(sessionId: string, elicitId?: string): Promise<PendingElicitRecord | null>;
  deletePending(sessionId: string, elicitId?: string, questionId?: string): Promise<void>;
  subscribeResult<T = unknown>(
    elicitId: string,
    callback: ElicitResultCallback<T>,
    sessionId?: string,
    questionId?: string,
  ): Promise<ElicitUnsubscribe>;
  publishResult<T = unknown>(
    elicitId: string,
    sessionId: string,
    result: ElicitResult<T>,
    questionId?: string,
  ): Promise<void>;
  destroy?(): Promise<void>;
  setPendingFallback(record: PendingElicitFallback): Promise<void>;
  getPendingFallback(elicitId: string, sessionId?: string): Promise<PendingElicitFallback | null>;
  deletePendingFallback(elicitId: string): Promise<boolean>;
  setResolvedResult(elicitId: string, result: ElicitResult<unknown>, sessionId?: string): Promise<void>;
  getResolvedResult(elicitId: string, sessionId?: string): Promise<ResolvedElicitResult | null>;
  deleteResolvedResult(elicitId: string): Promise<void>;
  subscribeFallbackResult(
    elicitId: string,
    callback: FallbackResultCallback,
    sessionId?: string,
  ): Promise<ElicitUnsubscribe>;
  publishFallbackResult(elicitId: string, sessionId: string, result: FallbackExecutionResult): Promise<void>;
}

/**
 * SQLite-backed elicitation store with EventEmitter-based pub/sub.
 *
 * Storage layout:
 * - `pending:{sessionId}` - The session's latest pending elicitation record
 * - `pending-elicit:{sessionId}:{elicitId}` - Each pending elicitation record, so open ones never mix
 * - `fallback:{elicitId}` - Fallback context
 * - `resolved:{elicitId}` - Pre-resolved results
 *
 * Pub/sub channels (via EventEmitter), so a result reaches only the session that asked:
 * - `result:{sessionId}:{elicitId}` - Elicitation results
 * - `fallback-result:{sessionId}:{elicitId}` - Fallback execution results
 */
export class SqliteElicitationStore implements ElicitationStoreInterface {
  private kv: SqliteKvStore;
  private emitter: EventEmitter;
  private keyPrefix: string;

  constructor(options: SqliteElicitationStoreOptions) {
    this.kv = new SqliteKvStore(options);
    this.emitter = new EventEmitter();
    this.emitter.setMaxListeners(100);
    this.keyPrefix = options.keyPrefix ?? 'mcp:elicit:';
  }

  private pendingKey(sessionId: string): string {
    return `${this.keyPrefix}pending:${sessionId}`;
  }

  private elicitationPendingKey(sessionId: string, elicitId: string): string {
    return `${this.keyPrefix}pending-elicit:${resultRoute(sessionId, elicitId)}`;
  }

  private fallbackKey(elicitId: string): string {
    return `${this.keyPrefix}fallback:${elicitId}`;
  }

  private resolvedKey(elicitId: string): string {
    return `${this.keyPrefix}resolved:${elicitId}`;
  }

  private resultChannel(sessionId: string, elicitId: string): string {
    return `result:${resultRoute(sessionId, elicitId)}`;
  }

  private fallbackResultChannel(sessionId: string, elicitId: string): string {
    return `fallback-result:${resultRoute(sessionId, elicitId)}`;
  }

  async setPending(record: PendingElicitRecord): Promise<void> {
    const ttlMs = record.expiresAt - Date.now();
    if (ttlMs <= 0) return;
    this.kv.setJSON(this.pendingKey(record.sessionId), record, ttlMs);
    this.kv.setJSON(this.elicitationPendingKey(record.sessionId, record.elicitId), record, ttlMs);
  }

  async getPending(sessionId: string, elicitId?: string): Promise<PendingElicitRecord | null> {
    return this.kv.getJSON<PendingElicitRecord>(
      elicitId === undefined ? this.pendingKey(sessionId) : this.elicitationPendingKey(sessionId, elicitId),
    );
  }

  async deletePending(sessionId: string, elicitId?: string, questionId?: string): Promise<void> {
    const latest = this.kv.getJSON<PendingElicitRecord>(this.pendingKey(sessionId));
    const target = elicitId ?? latest?.elicitId;
    if (target === undefined) return;
    // Another elicitation stays, and so does another question asked under the same id
    for (const key of [this.pendingKey(sessionId), this.elicitationPendingKey(sessionId, target)]) {
      const record = this.kv.getJSON<PendingElicitRecord>(key);
      const isMeant = questionId === undefined || record?.questionId === questionId;
      if (record?.elicitId === target && isMeant) this.kv.del(key);
    }
  }

  async subscribeResult<T = unknown>(
    elicitId: string,
    callback: ElicitResultCallback<T>,
    sessionId?: string,
    questionId?: string,
  ): Promise<ElicitUnsubscribe> {
    const channel = this.resultChannel(requireSubscriberSession(sessionId), elicitId);
    const handler = (result: ElicitResult<T>, answered?: string) => {
      const isForAnother = questionId !== undefined && answered !== undefined && answered !== questionId;
      if (!isForAnother) callback(result);
    };
    this.emitter.on(channel, handler);

    return async () => {
      this.emitter.removeListener(channel, handler);
    };
  }

  async publishResult<T = unknown>(
    elicitId: string,
    sessionId: string,
    result: ElicitResult<T>,
    questionId?: string,
  ): Promise<void> {
    // Clean up the pending record of this elicitation
    await this.deletePending(sessionId, elicitId, questionId);
    // Emit result to subscribers
    this.emitter.emit(this.resultChannel(sessionId, elicitId), result, questionId);
  }

  async setPendingFallback(record: PendingElicitFallback): Promise<void> {
    const elicitId = record['elicitId'] as string;
    if (!elicitId) return;
    // Default 5 minute TTL for fallbacks
    this.kv.setJSON(this.fallbackKey(elicitId), record, 300000);
  }

  async getPendingFallback(elicitId: string, _sessionId?: string): Promise<PendingElicitFallback | null> {
    return this.kv.getJSON<PendingElicitFallback>(this.fallbackKey(elicitId));
  }

  async deletePendingFallback(elicitId: string): Promise<boolean> {
    return this.kv.del(this.fallbackKey(elicitId));
  }

  async setResolvedResult(elicitId: string, result: ElicitResult<unknown>, _sessionId?: string): Promise<void> {
    // Default 5 minute TTL for resolved results
    this.kv.setJSON(this.resolvedKey(elicitId), result, 300000);
  }

  async getResolvedResult(elicitId: string, _sessionId?: string): Promise<ResolvedElicitResult | null> {
    return this.kv.getJSON<ResolvedElicitResult>(this.resolvedKey(elicitId));
  }

  async deleteResolvedResult(elicitId: string): Promise<void> {
    this.kv.del(this.resolvedKey(elicitId));
  }

  async subscribeFallbackResult(
    elicitId: string,
    callback: FallbackResultCallback,
    sessionId?: string,
  ): Promise<ElicitUnsubscribe> {
    const channel = this.fallbackResultChannel(requireSubscriberSession(sessionId), elicitId);
    const handler = (result: FallbackExecutionResult) => callback(result);
    this.emitter.on(channel, handler);

    return async () => {
      this.emitter.removeListener(channel, handler);
    };
  }

  async publishFallbackResult(elicitId: string, sessionId: string, result: FallbackExecutionResult): Promise<void> {
    this.emitter.emit(this.fallbackResultChannel(sessionId, elicitId), result);
  }

  async destroy(): Promise<void> {
    this.emitter.removeAllListeners();
    this.kv.close();
  }

  /**
   * Get the underlying KV store (for testing/advanced use).
   */
  getKvStore(): SqliteKvStore {
    return this.kv;
  }
}
