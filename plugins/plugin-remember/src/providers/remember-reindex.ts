import { Duty, type DutyRunContext, type FrontMcpLogger } from '@frontmcp/sdk';
import { randomUUID } from '@frontmcp/utils';

import { deserializeAndDecrypt, getKeySourceForScope, type EncryptionKeySource } from '../remember.crypto';
import type { RememberEntry, RememberScope, RememberServerOptions } from '../remember.types';
import {
  isExpiredIndexEntry,
  keysUnder,
  ownerIndexKey,
  parseIndexEntry,
  STORAGE_LAYOUT_VERSION,
  type RememberIndexEntry,
} from './remember-owner-index';
import type { RememberStoreInterface } from './remember-store.interface';

/** How often the reindex duty checks whether a reindex is due when `reindex.every` is not set. */
const DEFAULT_REINDEX_EVERY = '10m';

/** Where a reindex records that it went over the whole store, outside every scope's keys (as `__layout__` is). */
const REINDEX_MARKER_KEY = '__reindex__';

/** What a finished reindex records: the scopes it indexed, and when it finished. */
interface ReindexMarker {
  version: 1;
  scopes: RememberScope[];
  finishedAt: number;
}

/** What one reindex did. */
export interface RememberReindexResult {
  /** Index entries it wrote. */
  indexed: number;
  /** Whether it went over every value; one stopped early, or that failed on a value, finishes on its next run. */
  complete: boolean;
  /** Whether an earlier reindex already covered every scope this configuration indexes, so nothing was read. */
  alreadyDone: boolean;
}

/** Who a value is indexed under, and the key it was encrypted with, as its storage key names them. */
export interface ValueLocation {
  owner: string;
  scope: RememberScope;
  identity?: string;
  toolName?: string;
}

const STATELESS_USER = 'stateless-user:';

/** What the storage keys of a scope's values start with. */
export function valueKeyPrefix(keyPrefix: string, scope: RememberScope): string {
  return scope === 'global' ? `${keyPrefix}global:` : `${keyPrefix}${STORAGE_LAYOUT_VERSION}:${scope}:`;
}

/** The owner and key source a storage key names, or undefined for a key that is not a value of `scope`. */
export function valueLocationOf(keyPrefix: string, key: string, scope: RememberScope): ValueLocation | undefined {
  const prefix = valueKeyPrefix(keyPrefix, scope);
  if (!key.startsWith(prefix)) return undefined;
  if (scope === 'global') return { owner: 'global', scope };
  const parts = key.slice(prefix.length).split(':');
  if (parts.length < (scope === 'tool' ? 3 : 2)) return undefined;
  const [toolPart, identityPart] = scope === 'tool' ? parts : [undefined, parts[0]];
  const identity = safeDecode(identityPart);
  const toolName = toolPart === undefined ? undefined : safeDecode(toolPart);
  if (!identity || (scope === 'tool' && !toolName)) return undefined;
  if (scope === 'user') return { owner: `user:${identity}`, scope, identity };
  const owner = identity.startsWith(STATELESS_USER)
    ? `user:${identity.slice(STATELESS_USER.length)}`
    : `session:${identity}`;
  return { owner, scope, identity, toolName };
}

/** What the accessor derives the key of a value there from. */
export function keySourceAt(location: ValueLocation, config: RememberServerOptions): EncryptionKeySource {
  const { scope, identity, toolName } = location;
  return getKeySourceForScope(
    scope,
    { sessionId: identity ?? '', userId: identity, toolName },
    config.encryption?.customKey,
  );
}

/**
 * Rebuilds the owner index entries of values written before 2.0, which wrote none, so quotas count them, the retention
 * sweep removes them and erasure by owner finds them. It indexes the scopes this configuration indexes (all of them
 * with `quota`, each scope with a `retention`), writes an entry only where none is (never over one a 2.0 write set),
 * and records when it went over the whole store: a second run reads one key, and one that stopped picks up where the
 * index has no entry yet. It needs the store's atomic `setIfAbsent`, and writes nothing on a store without one.
 *
 * A session or tool value is indexed under its session; a value a signed-in user stored in a session is indexed by 2.0
 * under the user, which the storage key does not name, so erasing that user leaves it: erase it with
 * `eraseOwner({ sessionId })`, or let retention remove it.
 */
export class RememberReindex {
  private readonly keyPrefix: string;
  /** The same for the values under the earlier prefix. */
  private readonly earlier: RememberReindex | undefined;

  constructor(
    private readonly store: RememberStoreInterface,
    private readonly config: RememberServerOptions,
    private readonly logger?: Pick<FrontMcpLogger, 'info' | 'warn'>,
  ) {
    this.keyPrefix = config.keyPrefix ?? 'remember:';
    const { earlierKeyPrefix, ...options } = config;
    this.earlier =
      earlierKeyPrefix === undefined
        ? undefined
        : new RememberReindex(store, { ...options, keyPrefix: earlierKeyPrefix }, logger);
  }

  /** The scopes whose values the accessor indexes under this configuration. */
  get indexedScopes(): RememberScope[] {
    const { quota, retention } = this.config;
    const scopes: RememberScope[] = ['session', 'user', 'tool'];
    return [
      ...scopes.filter((scope) => quota || retention?.[scope]),
      ...(retention?.global ? ['global' as const] : []),
    ];
  }

  /** One reindex: every value of an indexed scope gets its index entry, unless an earlier run covered them all. */
  async reindex(signal?: AbortSignal, now = Date.now()): Promise<RememberReindexResult> {
    const own = await this.reindexOwn(signal, now);
    if (!this.earlier) return own;
    const earlier = await this.earlier.reindex(signal, now);
    return {
      indexed: own.indexed + earlier.indexed,
      complete: own.complete && earlier.complete,
      alreadyDone: own.alreadyDone && earlier.alreadyDone,
    };
  }

  private async reindexOwn(signal: AbortSignal | undefined, now: number): Promise<RememberReindexResult> {
    const scopes = this.indexedScopes;
    const marker = await this.readMarker();
    if (scopes.every((scope) => marker?.scopes.includes(scope)))
      return { indexed: 0, complete: true, alreadyDone: true };
    if (!this.store.setIfAbsent) {
      this.logger?.warn(
        'Remember reindex: this store has no atomic insert (setIfAbsent), so it writes no index entries: one could ' +
          'replace the entry a write just set. Use the memory, redis or upstash type, or a storage on memory, Redis, ' +
          'Upstash, SQLite, Cloudflare D1 or Durable Objects, to reindex.',
      );
      return { indexed: 0, complete: false, alreadyDone: false };
    }
    let indexed = 0;
    let complete = true;
    for (const scope of scopes) {
      for (const key of await keysUnder(this.store, this.keyPrefix, valueKeyPrefix(this.keyPrefix, scope))) {
        if (signal?.aborted) return { indexed, complete: false, alreadyDone: false };
        try {
          if (await this.indexValue(key, scope, now)) indexed++;
        } catch (error) {
          complete = false;
          this.logger?.warn(`Remember reindex: could not index a value: ${errorMessage(error)}`);
        }
      }
    }
    if (complete) await this.writeMarker([...new Set([...(marker?.scopes ?? []), ...scopes])], now);
    this.logger?.info(
      `Remember reindex: wrote ${indexed} index entries for values stored before 2.0` +
        (complete ? '' : '; some values failed, the next run tries them again'),
    );
    return { indexed, complete, alreadyDone: false };
  }

  async run(context: DutyRunContext): Promise<void> {
    await this.reindex(context.signal);
  }

  /** Writes the index entry of the value under `key`, where none is; false when there was one, or nothing to index. */
  private async indexValue(key: string, scope: RememberScope, now: number): Promise<boolean> {
    const location = valueLocationOf(this.keyPrefix, key, scope);
    if (!location) return false;
    const indexKey = ownerIndexKey(this.keyPrefix, location.owner, key);
    if (await this.store.exists(indexKey)) return false;
    const stored = await this.store.getValue<unknown>(key);
    if (stored === undefined || stored === null) return false;
    const raw = typeof stored === 'string' ? stored : JSON.stringify(stored);
    const entry = await this.readEntry(key, raw, location);
    if (!entry) return false;
    const expiresAt = entry.expiresAt;
    const indexEntry: RememberIndexEntry = {
      key,
      bytes: new TextEncoder().encode(raw).byteLength,
      createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : now,
      scope,
      ...(typeof expiresAt === 'number' && { expiresAt }),
      writeId: randomUUID(),
    };
    if (isExpiredIndexEntry(indexEntry, now)) return false;
    const ttlSeconds = indexEntry.expiresAt === undefined ? undefined : Math.ceil((indexEntry.expiresAt - now) / 1000);
    const written = JSON.stringify(indexEntry);
    if (!(await this.store.setIfAbsent?.(indexKey, written, ttlSeconds))) return false;
    if (await this.store.exists(key)) return true;
    if (this.store.deleteIfEquals) await this.store.deleteIfEquals(indexKey, written);
    else if (parseIndexEntry(await this.store.getValue(indexKey))?.writeId === indexEntry.writeId) {
      await this.store.delete(indexKey);
    }
    return false;
  }

  /** The value's entry, decrypted as the accessor would for its scope and identity; undefined when unreadable. */
  private async readEntry(key: string, raw: string, location: ValueLocation): Promise<RememberEntry | undefined> {
    if (this.config.encryption?.enabled === false) return parseEntry(raw);
    const keySource = keySourceAt(location, this.config);
    return (await deserializeAndDecrypt<RememberEntry>(raw, keySource, key)) ?? undefined;
  }

  private async readMarker(): Promise<ReindexMarker | undefined> {
    const stored = await this.store.getValue<unknown>(`${this.keyPrefix}${REINDEX_MARKER_KEY}`);
    const marker = (typeof stored === 'string' ? safeParse(stored) : stored) as Partial<ReindexMarker> | undefined;
    return marker?.version === 1 && Array.isArray(marker.scopes) ? (marker as ReindexMarker) : undefined;
  }

  private async writeMarker(scopes: RememberScope[], finishedAt: number): Promise<void> {
    const marker: ReindexMarker = { version: 1, scopes, finishedAt };
    await this.store.setValue(`${this.keyPrefix}${REINDEX_MARKER_KEY}`, JSON.stringify(marker));
  }
}

/** The reindex as a `@Duty`, run every `reindex.every` in one process of the machine: once done, a run reads one key. */
export function reindexDuty(every: number | string = DEFAULT_REINDEX_EVERY): typeof RememberReindex {
  class RememberReindexDuty extends RememberReindex {}
  Duty({ name: 'remember-reindex', every, scope: 'machine' })(RememberReindexDuty);
  return RememberReindexDuty;
}

function parseEntry(raw: string): RememberEntry | undefined {
  const parsed = safeParse(raw) as Partial<RememberEntry> | undefined;
  return parsed && typeof parsed === 'object' && 'value' in parsed ? (parsed as RememberEntry) : undefined;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function safeDecode(part: string): string | undefined {
  try {
    return decodeURIComponent(part);
  } catch {
    return undefined;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
