import {
  getRunningTool,
  isAnonymousSubject,
  Provider,
  ProviderScope,
  STATELESS_SESSION_ID,
  type FrontMcpContext,
  type FrontMcpLogger,
  type RunningTool,
} from '@frontmcp/sdk';
import { NAMESPACED_NAME_SEPARATOR, randomUUID, StorageNotSupportedError } from '@frontmcp/utils';

import { decryptValue, deserializeBlob, encryptAndSerialize, getKeySourceForScope } from '../remember.crypto';
import {
  RememberConfigurationError,
  RememberEarlierEntryError,
  RememberIdentityError,
  RememberQuotaExceededError,
} from '../remember.errors';
import { scheduleLegacyRememberPurge } from '../remember.legacy-purge';
import type {
  RememberEmbedder,
  RememberEntry,
  RememberForgetAllOptions,
  RememberForgetOptions,
  RememberGetOptions,
  RememberKnowsOptions,
  RememberListOptions,
  RememberQuotaOptions,
  RememberScope,
  RememberSearchOptions,
  RememberSearchResult,
  RememberServerOptions,
  RememberSetOptions,
} from '../remember.types';
import { earlierValuesOf, rewriteEntry, startEarlierEntriesPass } from './remember-earlier-entries';
import { cachedEarlierIndex, keepEarlierIndex } from './remember-earlier-index';
import { callerErasure, RememberEraser } from './remember-eraser.provider';
import { signedInIdentityOf, userIdentityOf, userIdOf, verifiedSessionIdOf } from './remember-identity';
import {
  encodeKeyPart,
  isExpiredIndexEntry,
  keysUnder,
  leftKey,
  ownerIndex,
  ownerIndexKey,
  ownerIndexPrefix,
  readIndexEntry,
  STORAGE_LAYOUT_VERSION,
  type RememberIndexEntry,
} from './remember-owner-index';
import { compactVector, cosineSimilarity, DEFAULT_MIN_SCORE, embeddingText } from './remember-semantic';
import type { RememberStoreInterface } from './remember-store.interface';

/** An entry as stored: with the value's embedding when semantic recall is on. */
type StoredEntry<T> = RememberEntry<T> & { embedding?: number[] };

/** Stands for an entry that is there and is refused, in a listing. */
const REFUSED = Symbol('refused');
type ListedEntry<T> = StoredEntry<T> | typeof REFUSED;

function refusedEntry(error: unknown): typeof REFUSED {
  if (error instanceof RememberEarlierEntryError) return REFUSED;
  throw error;
}

/** A stored entry as text. One a Redis or Upstash store wrote before it JSON-encoded strings comes back parsed. */
function textOf(stored: unknown): string {
  return typeof stored === 'string' ? stored : JSON.stringify(stored);
}

/** The entry without what only the store keeps (its embedding). */
function publicEntry<T>({ embedding: _embedding, ...entry }: StoredEntry<T>): RememberEntry<T> {
  return entry;
}

/** The owner the retention sweep finds `global` values under: they belong to no caller. */
const GLOBAL_OWNER = 'global';

interface ExceededLimit {
  limit: 'maxEntries' | 'maxBytes';
  value: number;
}

/** The limit of `quota` that `entries` exceed, if any. */
function exceededLimit(
  { maxEntries, maxBytes }: RememberQuotaOptions,
  entries: RememberIndexEntry[],
): ExceededLimit | undefined {
  if (maxEntries !== undefined && entries.length > maxEntries) return { limit: 'maxEntries', value: maxEntries };
  const bytes = entries.reduce((sum, { bytes }) => sum + bytes, 0);
  return maxBytes !== undefined && bytes > maxBytes ? { limit: 'maxBytes', value: maxBytes } : undefined;
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/**
 * The 1.x full name of a tool, whose owner id and name were joined with `:`: `notebook:notes` for `notebook.notes`.
 * The running tool's `name` marks where its owner id ends, so a dotted owner id or name keeps its dots
 * (`acme.api:notes` for app `acme.api`), and an `App.esm()` or `App.remote()` namespace was joined with `:` too
 * (`billing:esm:echo` for `billing.esm.echo`). `undefined` for a tool with no owner prefix. Tool-scoped memory stored
 * under it is read when the 2.0 name has none, so it survives the upgrade; new values are written under the 2.0 name.
 *
 * TODO(3.0): remove the 1.x tool-name fallback.
 */
export function legacyToolNameOf(tool: RunningTool | undefined): string | undefined {
  if (!tool) return undefined;
  const ownerEnd = tool.fullName.length - tool.name.length - NAMESPACED_NAME_SEPARATOR.length;
  if (ownerEnd <= 0 || !tool.fullName.endsWith(`${NAMESPACED_NAME_SEPARATOR}${tool.name}`)) return undefined;
  const namespacePrefix = tool.namespace && `${tool.namespace}${NAMESPACED_NAME_SEPARATOR}`;
  const name =
    namespacePrefix && tool.name.startsWith(namespacePrefix)
      ? `${tool.namespace}:${tool.name.slice(namespacePrefix.length)}`
      : tool.name;
  return `${tool.fullName.slice(0, ownerEnd)}:${name}`;
}

/** The life of a mark that must not expire: a store gives a key without a TTL its `defaultTTL`. */
const ENDLESS_SECONDS = 100 * 365 * 24 * 3600;

/** How long past its value's TTL an index entry lives until the write's TTL update lands, or when it fails. */
export const INDEX_EXPIRY_MARGIN_SECONDS = 3600;

/**
 * The whole seconds left until `expiresAt`, as a storage TTL: rounded up, and at least 1, since
 * stores take a positive integer (and an entry `getEntry()` just read has not expired yet).
 */
/** The indexed writes in progress on each store, by index key. */
const indexedWrites = new WeakMap<object, Map<string, Promise<void>>>();

/** Runs `write` once the earlier writes of `indexKey` to `store` on this instance settled. */
async function oneWriteAtATime(store: object, indexKey: string, write: () => Promise<void>): Promise<void> {
  const writes = indexedWrites.get(store) ?? new Map<string, Promise<void>>();
  indexedWrites.set(store, writes);
  const run = (writes.get(indexKey) ?? Promise.resolve()).then(write);
  const settled = run.catch(() => undefined);
  writes.set(indexKey, settled);
  try {
    await run;
  } finally {
    if (writes.get(indexKey) === settled) writes.delete(indexKey);
  }
}

/** The index entry's TTL until the value is written: its TTL plus the margin, never under the replaced value's. */
function reservationSeconds(ttlSeconds: number | undefined, previous: RememberIndexEntry | undefined, now: number) {
  if (!ttlSeconds) return ttlSeconds;
  if (!previous || isExpiredIndexEntry(previous, now)) return ttlSeconds + INDEX_EXPIRY_MARGIN_SECONDS;
  if (previous.expiresAt === undefined) return undefined;
  return Math.max(ttlSeconds, remainingSeconds(previous.expiresAt, now)) + INDEX_EXPIRY_MARGIN_SECONDS;
}

function remainingSeconds(expiresAt: number, now: number): number {
  return Math.max(1, Math.ceil((expiresAt - now) / 1000));
}

/** The deadline `ttlSeconds` from `now`, or undefined for no (or a zero) TTL. */
function expiryAfter(ttlSeconds: number | undefined, now: number): number | undefined {
  return ttlSeconds ? now + ttlSeconds * 1000 : undefined;
}

/**
 * Context-scoped accessor for remember storage.
 * Provides a human-friendly API for storing and retrieving values.
 *
 * @example
 * ```typescript
 * const remember = this.get(RememberAccessorToken);
 *
 * // Store a value
 * await remember.set('theme', 'dark');
 *
 * // Retrieve a value
 * const theme = await remember.get('theme', { defaultValue: 'light' });
 *
 * // Store with scope and TTL
 * await remember.set('token', 'xyz', { scope: 'session', ttl: 300 });
 *
 * // Check if remembered
 * if (await remember.knows('onboarded')) { ... }
 *
 * // Forget something
 * await remember.forget('token');
 * ```
 */
@Provider({
  name: 'provider:remember:accessor',
  description: 'Context-scoped accessor for RememberPlugin storage',
  scope: ProviderScope.CONTEXT,
})
export class RememberAccessor {
  private readonly store: RememberStoreInterface;
  private readonly ctx: FrontMcpContext;
  private readonly config: RememberServerOptions;
  private readonly keyPrefix: string;
  private readonly encryptionEnabled: boolean;

  constructor(
    store: RememberStoreInterface,
    ctx: FrontMcpContext,
    config: RememberServerOptions,
    private readonly logger?: Pick<FrontMcpLogger, 'warn' | 'debug'>,
    private readonly embedder?: RememberEmbedder,
  ) {
    this.store = store;
    this.ctx = ctx;
    this.config = config;
    this.keyPrefix = config.keyPrefix ?? 'remember:';
    this.encryptionEnabled = config.encryption?.enabled !== false;

    // Armed here rather than at startup because `DynamicPlugin` exposes no startup hook and
    // providers are not eagerly instantiated. Scheduling only — the sweep itself runs later,
    // on a timer, so no request ever waits for it.
    if (!config.skipLegacyPurge) {
      scheduleLegacyRememberPurge(store, config.earlierKeyPrefix ?? this.keyPrefix, {
        delayMs: config.legacyPurgeDelayMs,
        defaultTTL: config.defaultTTL,
        logger,
      });
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Public API
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Store a value in memory.
   *
   * Without a `ttl`, the plugin's `defaultTTL` applies, and the entry records the deadline either one sets.
   * An entry of an earlier version that `get()` refuses to open is not replaced: `forget()` its key first.
   *
   * @param key - The key to store under
   * @param value - The value to store (any JSON-serializable data)
   * @param options - Storage options (scope, ttl, brand, metadata)
   * @returns The stored entry, with its `expiresAt` deadline
   */
  async set<T>(key: string, value: T, options: RememberSetOptions = {}): Promise<RememberEntry<T>> {
    const scope = options.scope ?? 'session';
    const storageKey = this.buildStorageKey(key, scope);
    const now = Date.now();
    const ttlSeconds = this.withinRetention(scope, options.ttl ?? this.config.defaultTTL);

    const entry: RememberEntry<T> = {
      value,
      brand: options.brand,
      createdAt: now,
      updatedAt: now,
      expiresAt: expiryAfter(ttlSeconds, now),
      metadata: options.metadata,
    };

    const stored = await this.withEmbedding(entry);
    const serialized = this.encryptionEnabled
      ? await encryptAndSerialize(stored, this.getKeySource(scope), storageKey)
      : JSON.stringify(stored);

    const indexEntry: RememberIndexEntry = {
      key: storageKey,
      bytes: byteLength(serialized),
      createdAt: now,
      scope,
      ...(entry.expiresAt !== undefined && { expiresAt: entry.expiresAt }),
    };
    await this.assertNoEarlierEntry(key, scope);
    await this.writeIndexedValue(key, indexEntry, serialized, ttlSeconds);
    return entry;
  }

  /**
   * Retrieve a value from memory.
   *
   * @param key - The key to retrieve
   * @param options - Retrieval options (scope, defaultValue)
   * @returns The stored value or defaultValue if not found
   * @throws RememberEarlierEntryError for an entry of a version before 2.0.0, without `encryption.earlierValues:
   * 'rewrite'`. In `session` scope inside a session such an entry is not found instead: it ends with the session.
   */
  async get<T>(key: string, options: RememberGetOptions<T> = {}): Promise<T | undefined> {
    const scope = options.scope ?? 'session';
    const entry = await this.readScopedEntry<T>(key, scope);
    return entry ? entry.value : options.defaultValue;
  }

  /**
   * Get the full entry including metadata.
   *
   * @param key - The key to retrieve
   * @param options - Retrieval options (scope)
   * @returns The full entry or undefined if not found
   */
  async getEntry<T>(key: string, options: { scope?: RememberScope } = {}): Promise<RememberEntry<T> | undefined> {
    const scope = options.scope ?? 'session';
    const entry = await this.readScopedEntry<T>(key, scope);
    return entry && publicEntry(entry);
  }

  /**
   * Forget (delete) a value from memory.
   *
   * @param key - The key to forget
   * @param options - Options (scope)
   */
  async forget(key: string, options: RememberForgetOptions = {}): Promise<void> {
    const scope = options.scope ?? 'session';
    const storageKey = this.buildStorageKey(key, scope);
    await this.leaveEarlierEntries(key, scope);
    await this.forgetLegacyToolEntry(key, scope);
    await this.store.delete(storageKey);
    await this.deleteIndexEntry(scope, storageKey);
  }

  /**
   * Forget everything this caller stored: in one scope, or in the session, user and tool scopes when `scope` is
   * omitted. The caller is the signed-in user, else the verified session; `global` values belong to no caller.
   *
   * @returns How many values were deleted
   */
  async forgetAll(options: RememberForgetAllOptions = {}): Promise<number> {
    const erasure = callerErasure(this.ctx.authInfo);
    if (!erasure) throw this.identityRequired();
    return new RememberEraser(this.store, this.config).erase({ ...erasure, scope: options.scope });
  }

  /**
   * Check if a key is remembered: true when `get()` would return its value, or refuses to open it.
   *
   * @param key - The key to check
   * @param options - Options (scope)
   * @returns true if the key exists and has not expired
   */
  async knows(key: string, options: RememberKnowsOptions = {}): Promise<boolean> {
    const scope = options.scope ?? 'session';
    try {
      return (await this.readScopedEntry(key, scope)) !== undefined;
    } catch (error) {
      if (error instanceof RememberEarlierEntryError) return true;
      throw error;
    }
  }

  /**
   * List all remembered keys for a scope: the keys `get()` would return a value for, or refuses to open.
   *
   * @param options - Options (scope, pattern)
   * @returns Array of keys (without the scope prefix)
   */
  async list(options: RememberListOptions = {}): Promise<string[]> {
    const scope = options.scope ?? 'session';
    const earlierKeys = (await this.earlierEntries(scope, options.pattern)).map(([key]) => key);
    const keys = (await this.scopeEntries(scope, options.pattern)).map(([key]) => key);
    // TODO(3.0): remove the 1.x tool-name fallback.
    const legacyToolName = scope === 'tool' ? legacyToolNameOf(getRunningTool()) : undefined;
    const legacyKeys = legacyToolName
      ? (await this.scopeEntries(scope, options.pattern, legacyToolName)).map(([key]) => key)
      : [];
    return [...new Set([...keys, ...legacyKeys, ...earlierKeys])];
  }

  /**
   * The caller's values in a scope closest in meaning to `query`, best first: cosine similarity of their embeddings,
   * at least `minScore`. An entry `get()` refuses to open is not searched. Needs the plugin's `semantic` option; only values stored while it was on have an embedding.
   */
  async search<T = unknown>(query: string, options: RememberSearchOptions = {}): Promise<RememberSearchResult<T>[]> {
    const semantic = this.config.semantic;
    if (!semantic || !this.embedder) {
      throw new RememberConfigurationError(
        'RememberPlugin search() needs the semantic option: RememberPlugin.init({ semantic: {} })',
      );
    }
    const scope = options.scope ?? 'session';
    const minScore = options.minScore ?? semantic.minScore ?? DEFAULT_MIN_SCORE;
    // The last of a key counts: this server's own, then an earlier one of the tool's current name
    const earlierEntries = (await this.earlierEntries<T>(scope)).reverse();
    const entries = [...new Map([...earlierEntries, ...(await this.scopeEntries<T>(scope))])];
    const [queryVector] = await this.embedder.embed([query]);
    return entries
      .flatMap(([key, entry]) => {
        if (entry === REFUSED) return [];
        const score = entry.embedding ? cosineSimilarity(queryVector, entry.embedding) : -Infinity;
        return score >= minScore ? [{ key, value: entry.value, score, scope }] : [];
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, options.limit ?? 5);
  }

  /** The unexpired entries of a scope (of `toolName`'s tool memory, for the tool scope), by key. */
  private async scopeEntries<T>(
    scope: RememberScope,
    pattern = '*',
    toolName = this.toolName,
    keyPrefix = this.keyPrefix,
  ): Promise<Array<[string, ListedEntry<T>]>> {
    const scopePrefix = this.buildScopePrefix(scope, toolName, keyPrefix);
    // An id may hold `*`, which encoding keeps: the ids are matched literally, and the prefix checked again.
    const storageKeys = await keysUnder(this.store, keyPrefix, scopePrefix, pattern);
    const entries = await Promise.all(
      storageKeys.map((storageKey) => this.readEntry<T>(storageKey, scope, toolName).catch(refusedEntry)),
    );
    return storageKeys.flatMap((storageKey, index) => {
      const entry = entries[index];
      return entry ? [[storageKey.slice(scopePrefix.length), entry] as [string, ListedEntry<T>]] : [];
    });
  }

  /** The entries under the earlier prefix that still count for this server; none without such a prefix. */
  private async earlierEntries<T>(scope: RememberScope, pattern?: string): Promise<Array<[string, ListedEntry<T>]>> {
    const { earlierKeyPrefix } = this.config;
    if (earlierKeyPrefix === undefined) return [];
    const counting: Array<[string, ListedEntry<T>]> = [];
    for (const toolName of this.earlierToolNames(scope)) {
      for (const [key, entry] of await this.scopeEntries<T>(scope, pattern, toolName, earlierKeyPrefix)) {
        const storageKey = this.buildStorageKey(key, scope, toolName, earlierKeyPrefix);
        if (!(await this.isLeft(storageKey))) counting.push([key, entry]);
      }
    }
    return counting;
  }

  /**
   * The entry with its value's embedding, when semantic recall is on and the value has text to embed. When the
   * embedder fails the value is still stored, without an embedding, so `search()` skips it.
   */
  private async withEmbedding<T>(entry: RememberEntry<T>): Promise<StoredEntry<T>> {
    const semantic = this.config.semantic;
    if (!semantic || !this.embedder) return entry;
    const text = embeddingText(entry.value, semantic.field);
    if (text === undefined) return entry;
    try {
      const [vector] = await this.embedder.embed([text]);
      return { ...entry, embedding: compactVector(vector) };
    } catch (error) {
      this.logger?.warn(
        `Remember semantic: the embedder failed, so the value is stored without an embedding and search() skips it: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return entry;
    }
  }

  /**
   * Update an existing entry's value while preserving metadata.
   *
   * With a `ttl` the entry expires that many seconds from now; without one it keeps its current
   * expiry, in the store as well, so the store does not keep it past that (rounded up to a second).
   * An entry with no recorded expiry gets the plugin's `defaultTTL` from now, as the store would give it.
   *
   * @param key - The key to update
   * @param value - The new value
   * @param options - Options (scope, ttl)
   */
  async update<T>(key: string, value: T, options: { scope?: RememberScope; ttl?: number } = {}): Promise<boolean> {
    const scope = options.scope ?? 'session';
    const existing = await this.getEntry<T>(key, { scope });

    if (!existing) return false;

    const now = Date.now();
    const requested = expiryAfter(options.ttl, now) ?? existing.expiresAt ?? expiryAfter(this.config.defaultTTL, now);
    const expiresAt = this.expiryWithinRetention(scope, existing.createdAt, requested);
    const entry: RememberEntry<T> = {
      ...existing,
      value,
      updatedAt: now,
      expiresAt,
    };

    const storageKey = this.buildStorageKey(key, scope);
    const stored = await this.withEmbedding(entry);
    const serialized = this.encryptionEnabled
      ? await encryptAndSerialize(stored, this.getKeySource(scope), storageKey)
      : JSON.stringify(stored);

    const writtenAt = Date.now();
    // Deleting here could remove a concurrent set(); reads already treat the passed deadline as missing.
    if (expiresAt !== undefined && expiresAt <= writtenAt) return false;

    const storageTtl = expiresAt !== undefined ? remainingSeconds(expiresAt, writtenAt) : undefined;
    const indexEntry: RememberIndexEntry = {
      key: storageKey,
      bytes: byteLength(serialized),
      createdAt: existing.createdAt,
      scope,
      ...(expiresAt !== undefined && { expiresAt }),
    };
    await this.writeIndexedValue(key, indexEntry, serialized, storageTtl);
    return true;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Convenience Methods
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Get the session ID from context.
   *
   * This is the id the request carries, which under MCP 2026-07-28 the client chooses; it is not
   * proof of identity. Session and tool memory are namespaced by the verified session instead.
   */
  get sessionId(): string {
    return this.ctx.sessionId;
  }

  /**
   * Get the user ID from context (if available).
   */
  get userId(): string | undefined {
    return userIdOf(this.ctx.authInfo);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Private Methods
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * The signed-in caller that user-scoped memory belongs to: the user id, paired with the issuer of the token when
   * the token names one, since a subject is unique only within its issuer, and with the caller's tenant when the
   * server sets `auth.tenant`.
   */
  private get userIdentity(): string | undefined {
    return userIdentityOf(this.ctx.authInfo);
  }

  /** The signed-in user's identity, or undefined for an anonymous caller. */
  private get signedInIdentity(): string | undefined {
    return signedInIdentityOf(this.ctx.authInfo);
  }

  /**
   * Who this caller's values are indexed, counted and erased under: the signed-in user, else the verified session.
   * Undefined for an anonymous caller without a session, who can store nothing outside `global`.
   */
  private get owner(): string | undefined {
    const user = this.signedInIdentity;
    if (user) return `user:${user}`;
    const session = this.verifiedSessionId;
    return session ? `session:${session}` : undefined;
  }

  /**
   * The owner a value of `scope` is indexed under, when something needs the index: `quota` counts it, the retention
   * sweep reads its age, and erasure finds a signed-in user's session and tool values by it (they live under the
   * session id). `global` values are indexed only for the sweep.
   */
  private indexOwnerFor(scope: RememberScope): string | undefined {
    if (scope === 'global') return this.config.retention?.global ? GLOBAL_OWNER : undefined;
    const owner = this.owner;
    if (!owner) return undefined;
    if (this.config.quota || this.config.retention?.[scope]) return owner;
    return scope !== 'user' && this.signedInIdentity && this.verifiedSessionId ? owner : undefined;
  }

  /** A TTL no longer than the scope's `retention`. */
  private withinRetention(scope: RememberScope, ttlSeconds: number | undefined): number | undefined {
    const retention = this.config.retention?.[scope];
    if (!retention) return ttlSeconds;
    return ttlSeconds ? Math.min(ttlSeconds, retention) : retention;
  }

  /** A deadline no later than `createdAt` plus the scope's `retention`. */
  private expiryWithinRetention(scope: RememberScope, createdAt: number, expiresAt: number | undefined) {
    const retention = this.config.retention?.[scope];
    if (!retention) return expiresAt;
    const limit = createdAt + retention * 1000;
    return expiresAt === undefined ? limit : Math.min(expiresAt, limit);
  }

  /**
   * Writes a value after its index entry, so a failed write never leaves a value that quota, the retention sweep and
   * erasure cannot see, and checks the quota with that entry already in the index: writers racing for the last slot
   * may all be refused, but never all pass. A refused or failed write, the index write itself included, puts the
   * previous index entry back, only while the index still holds its own entry (an index write that never landed puts
   * nothing back); writes of one key on this instance run one at a time. The index entry gets the value's TTL only
   * once the value is written (until then, that TTL or what the replaced value has left, plus a margin), so it cannot
   * expire before a rollback has put the previous one back, nor leave the previous value unindexed if the write stops.
   */
  private async writeIndexedValue(
    key: string,
    entry: RememberIndexEntry,
    serialized: string,
    ttlSeconds: number | undefined,
  ): Promise<void> {
    const owner = this.indexOwnerFor(entry.scope);
    const indexKey = owner && ownerIndexKey(this.keyPrefix, owner, entry.key);
    const write = async () => {
      const previous = indexKey ? await readIndexEntry(this.store, indexKey) : undefined;
      const written = JSON.stringify({ ...entry, writeId: randomUUID() });
      const reservation = reservationSeconds(ttlSeconds, previous, Date.now());
      try {
        if (indexKey) await this.store.setValue(indexKey, written, reservation);
        await this.assertWithinQuota(key, entry);
        const sessionIndexKey = this.sessionIndexKeyOfUserValue(entry);
        if (sessionIndexKey) await this.store.delete(sessionIndexKey);
        await this.store.setValue(entry.key, serialized, ttlSeconds);
      } catch (error) {
        if (indexKey) await this.restoreIndexEntry(indexKey, written, previous);
        throw error;
      }
      if (indexKey && ttlSeconds !== undefined) await this.expireIndexEntry(indexKey, written, ttlSeconds);
    };
    await (indexKey ? oneWriteAtATime(this.store, indexKey, write) : write());
    // The 1.x copy goes, and the earlier one stops counting, only once the replacement is written
    await this.forgetLegacyToolEntry(key, entry.scope);
    await this.leaveEarlierEntries(key, entry.scope);
  }

  /**
   * The index entry under the verified session for a session or tool value a signed-in user writes: one a reindex or an
   * anonymous write in that session left, describing an older value. It goes before the value is written, so the
   * retention sweep never removes the new value by the old one's age.
   */
  private sessionIndexKeyOfUserValue(entry: RememberIndexEntry): string | undefined {
    const session = this.verifiedSessionId;
    if (entry.scope === 'user' || entry.scope === 'global' || !session || !this.signedInIdentity) return undefined;
    return ownerIndexKey(this.keyPrefix, `session:${session}`, entry.key);
  }

  /** Gives `indexKey` its TTL while it still holds `written`; on failure it keeps its margin, and the write stands. */
  private async expireIndexEntry(indexKey: string, written: string, ttlSeconds: number): Promise<void> {
    try {
      if (await this.replacedInOneStep(indexKey, written, written, ttlSeconds)) return;
      if ((await this.store.getValue<unknown>(indexKey)) === written) {
        await this.store.setValue(indexKey, written, ttlSeconds);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger?.warn(
        `Remember: the value is stored, but its index entry could not take the value's TTL, so it expires up to ` +
          `${INDEX_EXPIRY_MARGIN_SECONDS} seconds after the value: ${reason}`,
      );
    }
  }

  /** Runs the store's `replaceIfEquals`; false when it has none, or its storage refuses it as unsupported. */
  private async replacedInOneStep(key: string, expected: string, value: string, ttlSeconds?: number): Promise<boolean> {
    if (!this.store.replaceIfEquals) return false;
    try {
      await this.store.replaceIfEquals(key, expected, value, ttlSeconds);
      return true;
    } catch (error) {
      if (error instanceof StorageNotSupportedError) return false;
      throw error;
    }
  }

  /**
   * Puts `previous` back under `indexKey` (or deletes it) while it still holds `written`, in one step on a store that
   * compares and replaces (or deletes): the previous entry is never missing meanwhile, so a write of another key cannot
   * take its slot. Other stores read and then write the previous entry over their own, so the slot stays taken too, but
   * a write of the same key another instance lands between the two can be overwritten (one instance writes a key one
   * at a time). Nothing is put back once the index no longer holds `written`, including when it never did.
   */
  private async restoreIndexEntry(indexKey: string, written: string, previous: RememberIndexEntry | undefined) {
    const now = Date.now();
    const restored = previous && !isExpiredIndexEntry(previous, now) ? previous : undefined;
    const ttlSeconds = restored?.expiresAt !== undefined ? remainingSeconds(restored.expiresAt, now) : undefined;
    if (restored && (await this.replacedInOneStep(indexKey, written, JSON.stringify(restored), ttlSeconds))) return;
    if (!restored && this.store.deleteIfEquals) {
      await this.store.deleteIfEquals(indexKey, written);
      return;
    }
    const current = await this.store.getValue<unknown>(indexKey);
    if (current !== written) return;
    if (restored) await this.store.setValue(indexKey, JSON.stringify(restored), ttlSeconds);
    else await this.store.delete(indexKey);
  }

  /**
   * Refuse a write that takes the caller past `quota`. The owner index already holds `entry` (it replaced the entry of
   * the value it replaces), and expired entries do not count. Values under the earlier prefix count while they are read.
   */
  private async assertWithinQuota(key: string, entry: RememberIndexEntry): Promise<void> {
    const quota = this.config.quota;
    const owner = entry.scope === 'global' ? undefined : this.owner;
    if (!quota || !owner) return;
    const now = Date.now();
    const index = new Map(
      [...(await ownerIndex(this.store, this.keyPrefix, owner))].filter(
        ([, indexed]) => !isExpiredIndexEntry(indexed, now),
      ),
    );
    // A store whose listing lags (Cloudflare KV) may not list the entry just written yet.
    index.set(ownerIndexKey(this.keyPrefix, owner, entry.key), entry);
    const own = [...index.values()];
    const exceeded = exceededLimit(quota, own) ?? (await this.limitExceededWithEarlier(quota, owner, own, key, entry));
    if (exceeded) throw new RememberQuotaExceededError(exceeded.limit, exceeded.value);
  }

  /**
   * The limit that `own` exceeds together with the owner's values under the earlier prefix. Their index is listed at
   * most once a minute on this instance, and again before a write is refused because of them.
   */
  private async limitExceededWithEarlier(
    quota: RememberQuotaOptions,
    owner: string,
    own: RememberIndexEntry[],
    key: string,
    entry: RememberIndexEntry,
  ): Promise<ExceededLimit | undefined> {
    const { earlierKeyPrefix } = this.config;
    if (earlierKeyPrefix === undefined) return undefined;
    const now = Date.now();
    const replaced = new Set([
      ...own.map((indexed) => earlierKeyPrefix + indexed.key.slice(this.keyPrefix.length)),
      ...this.earlierToolNames(entry.scope).map((tool) =>
        this.buildStorageKey(key, entry.scope, tool, earlierKeyPrefix),
      ),
    ]);
    const exceededWith = (earlier: RememberIndexEntry[]) => {
      const counting = earlier.filter((indexed) => {
        const expiresAt = this.expiryWithinRetention(indexed.scope, indexed.createdAt, indexed.expiresAt);
        return !replaced.has(indexed.key) && (expiresAt === undefined || expiresAt > now);
      });
      return exceededLimit(quota, [...own, ...counting]);
    };
    const ownerKey = ownerIndexPrefix(this.keyPrefix, owner);
    const cached = cachedEarlierIndex(this.store, ownerKey, now);
    if (cached && !exceededWith(cached)) return undefined;
    const listed = [...(await ownerIndex(this.store, earlierKeyPrefix, owner)).values()];
    const left = await Promise.all(listed.map((indexed) => this.isLeft(indexed.key)));
    const earlier = listed.filter((_, position) => !left[position]);
    keepEarlierIndex(this.store, ownerKey, earlier, now);
    return exceededWith(earlier);
  }

  private async deleteIndexEntry(scope: RememberScope, storageKey: string): Promise<void> {
    const owner = this.indexOwnerFor(scope);
    if (owner) await this.store.delete(ownerIndexKey(this.keyPrefix, owner, storageKey));
  }

  private identityRequired(): RememberIdentityError {
    return new RememberIdentityError(
      'Remember cannot forget everything for an unauthenticated request without a verified session: there is no ' +
        'caller to erase for. Authenticate the request or use a stateful transport.',
    );
  }

  /**
   * Build the full storage key including scope prefix.
   */
  private buildStorageKey(
    key: string,
    scope: RememberScope,
    toolName = this.toolName,
    keyPrefix = this.keyPrefix,
  ): string {
    return this.buildScopePrefix(scope, toolName, keyPrefix) + key;
  }

  /**
   * The entry of `key` in `scope`. Tool-scoped memory stored by 1.x, under the tool's `owner:name` name (and
   * encrypted for it), is read when the 2.0 name has no entry; an entry under the earlier prefix after both.
   */
  private async readScopedEntry<T>(key: string, scope: RememberScope): Promise<StoredEntry<T> | undefined> {
    const entry = await this.readOwnEntry<T>(key, scope);
    if (entry || this.config.earlierKeyPrefix === undefined) return entry;
    // An entry written since the first read left the earlier one behind
    return (await this.readEarlierEntry<T>(key, scope)) ?? (await this.readOwnEntry<T>(key, scope));
  }

  private async readOwnEntry<T>(key: string, scope: RememberScope): Promise<StoredEntry<T> | undefined> {
    const entry = await this.readEntry<T>(this.buildStorageKey(key, scope), scope);
    if (entry || scope !== 'tool') return entry;
    // TODO(3.0): remove the 1.x tool-name fallback.
    const legacyToolName = legacyToolNameOf(getRunningTool());
    if (!legacyToolName) return undefined;
    return this.readEntry<T>(this.buildStorageKey(key, scope, legacyToolName), scope, legacyToolName);
  }

  /** The entry of `key` under the earlier prefix, while it counts for this server. */
  private async readEarlierEntry<T>(key: string, scope: RememberScope): Promise<StoredEntry<T> | undefined> {
    for (const toolName of this.earlierToolNames(scope)) {
      const storageKey = this.buildStorageKey(key, scope, toolName, this.config.earlierKeyPrefix);
      const entry = await this.readEntry<T>(storageKey, scope, toolName).catch(async (error: unknown) => {
        if (error instanceof RememberEarlierEntryError && (await this.isLeft(storageKey))) return undefined;
        throw error;
      });
      if (entry && !(await this.isLeft(storageKey))) return entry;
    }
    return undefined;
  }

  /** Refuses a write that would take the place of an entry of an earlier version that reads refuse to open. */
  private async assertNoEarlierEntry(key: string, scope: RememberScope): Promise<void> {
    if (!this.encryptionEnabled || !this.outlivesSession(scope)) return;
    if (earlierValuesOf(this.store, this.config, this.logger).rewrites) return;
    if (await this.readOwnEntry(key, scope)) return;
    if (this.config.earlierKeyPrefix !== undefined) await this.readEarlierEntry(key, scope);
  }

  /**
   * Whether the values of a scope are kept past the session: all but those of `session` scope, which are kept for the
   * user where a signed-in caller has no session.
   */
  private outlivesSession(scope: RememberScope): boolean {
    return scope !== 'session' || this.verifiedSessionId === undefined;
  }

  /** The tool names a scope's earlier entries can be under: for tool scope the 1.x name too. */
  private earlierToolNames(scope: RememberScope): string[] {
    const legacyToolName = scope === 'tool' ? legacyToolNameOf(getRunningTool()) : undefined;
    return legacyToolName ? [this.toolName, legacyToolName] : [this.toolName];
  }

  private async isLeft(earlierStorageKey: string): Promise<boolean> {
    return this.store.exists(leftKey(this.keyPrefix, earlierStorageKey));
  }

  /**
   * Marks the entries of `key` under the earlier prefix as left, each for as long as it can live, so none comes back
   * once the entry that replaced it expires or is forgotten.
   */
  private async leaveEarlierEntries(key: string, scope: RememberScope): Promise<void> {
    if (this.config.earlierKeyPrefix === undefined) return;
    for (const toolName of this.earlierToolNames(scope)) {
      const storageKey = this.buildStorageKey(key, scope, toolName, this.config.earlierKeyPrefix);
      if (!(await this.store.exists(storageKey))) continue;
      const expiresAt = await this.expiryOf(storageKey, scope, toolName);
      const ttlSeconds = expiresAt === undefined ? ENDLESS_SECONDS : remainingSeconds(expiresAt, Date.now()) + 1;
      await this.store.setValue(leftKey(this.keyPrefix, storageKey), '1', ttlSeconds);
    }
  }

  /**
   * Deletes the 1.x entry of a tool-scoped `key`: after `set()` and `update()` wrote the 2.0 one, so a failed write keeps
   * the older value, and before `forget()` deletes the 2.0 one, so a failed delete cannot bring the older value back.
   *
   * TODO(3.0): remove the 1.x tool-name fallback.
   */
  private async forgetLegacyToolEntry(key: string, scope: RememberScope): Promise<void> {
    if (scope !== 'tool') return;
    const legacyToolName = legacyToolNameOf(getRunningTool());
    if (legacyToolName) await this.store.delete(this.buildStorageKey(key, scope, legacyToolName));
  }

  /**
   * The session id the server verified for this request, or undefined when there is none.
   *
   * Read from the verified auth info (`authInfo.sessionId` from the transport, `extra.sessionId`
   * from session verification, which records only a session the request presented), the same rule
   * CONTEXT providers are cached by. Never `FrontMcpContext.sessionId` alone: under MCP 2026-07-28
   * that is whatever `mcp-session-id` the caller sent, including another caller's. The stateless
   * transport's shared `__stateless__` id identifies no one.
   */
  private get verifiedSessionId(): string | undefined {
    // The first usable id: a stateless transport's `__stateless__` must not hide a session that
    // session verification recorded in `extra.sessionId`.
    return verifiedSessionIdOf(this.ctx.authInfo);
  }

  /**
   * The identity that namespaces session- and tool-scoped storage.
   *
   * Only a session the server verified identifies one client across requests. Keying on the
   * session id a request merely carries let a caller read or overwrite another caller's memory by
   * sending that caller's `mcp-session-id` (MCP 2026-07-28), and put every stateless client under
   * the shared `__stateless__` id (GHSA-225p-f8jh-f3rh). A request without a verified session
   * (stateless transport, MCP 2026-07-28, or a session id the server did not verify) falls back to
   * the authenticated principal, the only per-client identity it has; with neither, it has no
   * business reading or writing per-client memory at all. An anonymous subject (`anon:…`) is no
   * principal: without a session, the server makes a new one up for each request.
   */
  private resolveSessionIdentity(): string {
    const sessionId = this.verifiedSessionId;
    if (sessionId) {
      return sessionId;
    }

    const userId = this.userId;
    if (userId && !isAnonymousSubject(userId)) {
      return `stateless-user:${this.userIdentity}`;
    }

    throw new RememberIdentityError(
      'Remember cannot use session or tool scope for an unauthenticated request without a verified session: ' +
        `a stateless request shares the session id "${STATELESS_SESSION_ID}", and an mcp-session-id the server ` +
        'did not verify could belong to any caller, so the data would be shared across clients. Authenticate the ' +
        "request, use a stateful transport, or choose the 'global' scope if the data really is shared.",
    );
  }

  /**
   * The tool that tool-scoped memory belongs to: the tool whose `execute()` is running (its
   * owner-qualified name). Read when the memory is used, not when this accessor was built (it can
   * serve several calls), so a tool that calls other tools still gets its own. Outside a tool,
   * `'unknown'`.
   */
  private get toolName(): string {
    return getRunningTool()?.fullName ?? 'unknown';
  }

  /**
   * Build the scope-specific prefix.
   *
   * Every variable component is encoded, because the separator is also a legal character in
   * a user id, a tool name and a memory key. Left raw, identity `a` with key `b:c` produces
   * the same storage key as identity `a:b` with key `c` — one client reading or overwriting
   * another's value through nothing more exotic than a colon in a name.
   */
  private buildScopePrefix(scope: RememberScope, toolName = this.toolName, keyPrefix = this.keyPrefix): string {
    switch (scope) {
      case 'session':
        return `${keyPrefix}${STORAGE_LAYOUT_VERSION}:session:${encodeKeyPart(this.resolveSessionIdentity())}:`;
      case 'user': {
        const userId = this.userId;
        // An anonymous subject (`anon:…`) is no user: it is made up for one session, or for each
        // request without one, so memory kept under it is never found again (#647).
        if (!userId || isAnonymousSubject(userId)) {
          // 'anonymous' pooled every unauthenticated caller into one namespace, which is the
          // same cross-client disclosure as the stateless case above.
          throw new RememberIdentityError(
            'Remember cannot use user scope without an authenticated user: all unauthenticated ' +
              "callers would share one namespace. Authenticate the request or use the 'global' scope.",
          );
        }
        return `${keyPrefix}${STORAGE_LAYOUT_VERSION}:user:${encodeKeyPart(this.userIdentity ?? userId)}:`;
      }
      case 'tool':
        return (
          `${keyPrefix}${STORAGE_LAYOUT_VERSION}:tool:` +
          `${encodeKeyPart(toolName)}:${encodeKeyPart(this.resolveSessionIdentity())}:`
        );
      case 'global':
        return `${keyPrefix}global:`;
    }
  }

  /**
   * Get the encryption key source for a scope.
   */
  private getKeySource(scope: RememberScope, toolName = this.toolName) {
    // Must match the namespace: a key derived from the raw '__stateless__' id would be the
    // same constant for every client, exactly as the storage key was.
    const needsSessionIdentity = scope === 'session' || scope === 'tool';

    return getKeySourceForScope(
      scope,
      {
        sessionId: needsSessionIdentity ? this.resolveSessionIdentity() : this.ctx.sessionId,
        userId: this.userIdentity,
        toolName: scope === 'tool' ? toolName : undefined,
      },
      this.config.encryption?.customKey,
    );
  }

  /** The entry stored under `storageKey`, if readable and unexpired; an expired one of this server is deleted. */
  private async readEntry<T>(
    storageKey: string,
    scope: RememberScope,
    toolName = this.toolName,
  ): Promise<StoredEntry<T> | undefined> {
    const stored = await this.store.getValue<unknown>(storageKey);
    if (!stored) return undefined;

    const entry = this.encryptionEnabled
      ? await this.openEntry<T>(storageKey, stored, scope, toolName)
      : this.parseEntry<T>(textOf(stored));
    if (!entry) return undefined;

    const expiresAt = this.expiryWithinRetention(scope, entry.createdAt, entry.expiresAt);
    if (expiresAt && Date.now() > expiresAt) {
      if (storageKey.startsWith(this.keyPrefix)) {
        await this.store.delete(storageKey);
        await this.deleteIndexEntry(scope, storageKey);
      }
      return undefined;
    }
    return entry;
  }

  /**
   * Decrypts an entry. With `earlierValues: 'rewrite'` one of an earlier version is stored again bound to its key.
   * Otherwise it is refused: with an error in a scope that outlives the session, and as missing in a session.
   */
  private async openEntry<T>(
    storageKey: string,
    stored: unknown,
    scope: RememberScope,
    toolName: string,
  ): Promise<StoredEntry<T> | null> {
    const blob = deserializeBlob(textOf(stored));
    if (!blob) return null;
    const earlierValues = blob.v === undefined ? earlierValuesOf(this.store, this.config, this.logger) : undefined;
    const keySource = this.getKeySource(scope, toolName);
    const entry = await decryptValue<StoredEntry<T>>(blob, keySource, storageKey);
    if (entry && earlierValues && !earlierValues.rewrites) {
      const expiresAt = this.expiryWithinRetention(scope, entry.createdAt, entry.expiresAt);
      if (expiresAt !== undefined && expiresAt < Date.now()) return entry;
      earlierValues.warnOfRefusal();
      if (this.outlivesSession(scope)) throw new RememberEarlierEntryError(earlierValues.refusal);
      return null;
    }
    if (entry && earlierValues) {
      const bound = await encryptAndSerialize(entry, keySource, storageKey);
      const ttlSeconds = entry.expiresAt === undefined ? undefined : remainingSeconds(entry.expiresAt, Date.now());
      await rewriteEntry(this.store, earlierValues, { storageKey, stored, bound, ttlSeconds });
    }
    return entry;
  }

  /** When the entry under `storageKey` expires, also for one of an earlier version that is refused. */
  private async expiryOf(storageKey: string, scope: RememberScope, toolName: string): Promise<number | undefined> {
    const stored = await this.store.getValue<unknown>(storageKey);
    if (!stored) return undefined;
    const raw = textOf(stored);
    const blob = this.encryptionEnabled ? deserializeBlob(raw) : undefined;
    const entry = blob
      ? await decryptValue<RememberEntry>(blob, this.getKeySource(scope, toolName), storageKey)
      : this.parseEntry(raw);
    return entry ? this.expiryWithinRetention(scope, entry.createdAt, entry.expiresAt) : undefined;
  }

  /**
   * Parse a JSON entry (when encryption is disabled).
   */
  private parseEntry<T>(raw: string): RememberEntry<T> | null {
    try {
      return JSON.parse(raw) as RememberEntry<T>;
    } catch {
      return null;
    }
  }
}

/**
 * Factory function for creating RememberAccessor instances.
 * Used by the plugin's dynamicProviders.
 */
export function createRememberAccessor(
  store: RememberStoreInterface,
  ctx: FrontMcpContext,
  config: RememberServerOptions,
  logger?: Pick<FrontMcpLogger, 'warn' | 'debug'>,
  embedder?: RememberEmbedder,
): RememberAccessor {
  startEarlierEntriesPass(store, config, logger);
  return new RememberAccessor(store, ctx, config, logger, embedder);
}
