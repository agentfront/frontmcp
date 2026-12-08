import { Provider, ProviderScope } from '@frontmcp/sdk';

import type { CacheStoreInterface } from '../cache.types';

type Entry = {
  value: string;
  /** size of the key and the value, in UTF-8 bytes */
  bytes: number;
  /** epoch millis when this entry expires (undefined = no TTL) */
  expiresAt?: number;
  /** per-key timeout when TTL is short enough to schedule */
  timeout?: NodeJS.Timeout;
};

export interface CacheMemoryProviderOptions {
  /** Seconds between sweeps that remove expired entries. Default 60. */
  sweepIntervalSeconds?: number;
  /** Most entries kept; the least recently used goes first. `0` keeps any number. Default 10,000. */
  maxEntries?: number;
  /** Most UTF-8 bytes of keys and values kept; the least recently used goes first. `0` keeps any size. Default 64 MiB. */
  maxBytes?: number;
}

export const DEFAULT_MEMORY_CACHE_MAX_ENTRIES = 10_000;
export const DEFAULT_MEMORY_CACHE_MAX_BYTES = 64 * 1024 * 1024;

const MAX_TIMEOUT_MS = 2 ** 31 - 1; // ~24.8 days (Node setTimeout limit)

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function utf8Length(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && isLowSurrogate(text.charCodeAt(index + 1))) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}

function readLimit(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`CacheMemoryProvider ${name} must be a whole number of 0 or more, got ${String(value)}.`);
  }
  return value;
}

@Provider({
  name: 'provider:cache:memory',
  description: 'Memory-based cache provider',
  scope: ProviderScope.GLOBAL,
})
export default class CacheMemoryProvider implements CacheStoreInterface {
  /** Kept in least recently used order: the first key is the next to evict. */
  private readonly memory = new Map<string, Entry>();
  /** The generation of each key renewed so far, and when it expires (never when undefined). */
  private readonly generations = new Map<string, { generation: number; expiresAt?: number }>();
  private lastGeneration = 0;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private totalBytes = 0;
  private sweeper?: NodeJS.Timeout;

  /** Takes the options, or the sweep interval in seconds. */
  constructor(options: CacheMemoryProviderOptions | number = {}) {
    const resolved = typeof options === 'number' ? { sweepIntervalSeconds: options } : options;
    this.maxEntries = readLimit('maxEntries', resolved.maxEntries, DEFAULT_MEMORY_CACHE_MAX_ENTRIES);
    this.maxBytes = readLimit('maxBytes', resolved.maxBytes, DEFAULT_MEMORY_CACHE_MAX_BYTES);
    this.sweeper = setInterval(() => this.sweep(), (resolved.sweepIntervalSeconds ?? 60) * 1000);
    // don't keep the process alive just for the sweeper (Node >=14)
    (this.sweeper as { unref?: () => void }).unref?.();
  }

  /** Set a value, JSON-encoded so a string, object or JSON primitive reads back with its type */
  async setValue(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    const strValue = JSON.stringify(value);

    // drop any previous entry (and its timeout) on this key
    this.remove(key);
    // `undefined`, a function or a symbol has no JSON form, and reads back as a miss
    if (strValue === undefined) return;

    const entry: Entry = { value: strValue, bytes: utf8Length(key) + utf8Length(strValue) };
    if (this.maxBytes > 0 && entry.bytes > this.maxBytes) return;

    if (ttlSeconds && ttlSeconds > 0) {
      const ttlMs = ttlSeconds * 1000;
      entry.expiresAt = Date.now() + ttlMs;

      // Only schedule a timer if within Node's setTimeout limit; otherwise rely on sweeper/lazy purge
      if (ttlMs <= MAX_TIMEOUT_MS) {
        entry.timeout = setTimeout(() => {
          // final check guards against clock drift or updates
          const e = this.memory.get(key);
          if (e && e.expiresAt && e.expiresAt <= Date.now()) {
            this.remove(key);
          }
        }, ttlMs);
        (entry.timeout as { unref?: () => void }).unref?.();
      }
    }

    this.memory.set(key, entry);
    this.totalBytes += entry.bytes;
    this.evictOverLimits();
  }

  /** Get a value and automatically parse JSON if possible */
  async getValue<T = unknown>(key: string, defaultValue?: T): Promise<T | undefined> {
    const entry = this.memory.get(key);
    if (!entry) return defaultValue;

    if (this.isExpired(entry)) {
      await this.delete(key);
      return defaultValue;
    }

    this.markUsed(key, entry);
    const raw = entry.value;
    try {
      return JSON.parse(raw) as T;
    } catch {
      // fallback for plain string values
      return raw as unknown as T;
    }
  }

  /** Delete a key */
  async delete(key: string): Promise<void> {
    this.remove(key);
  }

  /** Check if a key exists (and not expired) */
  async exists(key: string): Promise<boolean> {
    const entry = this.memory.get(key);
    if (!entry) return false;
    if (this.isExpired(entry)) {
      await this.delete(key);
      return false;
    }
    return true;
  }

  async readGenerations(generationKeys: readonly string[]): Promise<(string | null)[]> {
    const now = Date.now();
    return generationKeys.map((generationKey) => {
      const renewed = this.generations.get(generationKey);
      if (renewed?.expiresAt !== undefined && renewed.expiresAt <= now) this.generations.delete(generationKey);
      return renewed && this.generations.has(generationKey) ? String(renewed.generation) : null;
    });
  }

  async renewGenerations(generationKeys: readonly string[], ttlSeconds?: number): Promise<void> {
    const expiresAt = ttlSeconds === undefined ? undefined : Date.now() + ttlSeconds * 1000;
    for (const generationKey of generationKeys) {
      this.lastGeneration += 1;
      this.generations.set(generationKey, { generation: this.lastGeneration, expiresAt });
    }
  }

  /** Gracefully close the provider */
  async close(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    for (const [, entry] of this.memory) {
      if (entry.timeout) clearTimeout(entry.timeout);
    }
    this.memory.clear();
    this.generations.clear();
    this.totalBytes = 0;
  }

  /** The number of entries and their size in UTF-8 bytes. */
  getStats(): { entries: number; bytes: number; maxEntries: number; maxBytes: number } {
    return { entries: this.memory.size, bytes: this.totalBytes, maxEntries: this.maxEntries, maxBytes: this.maxBytes };
  }

  // ---- internals ----

  private isExpired(entry: Entry): boolean {
    return entry.expiresAt !== undefined && entry.expiresAt <= Date.now();
  }

  private remove(key: string): void {
    const entry = this.memory.get(key);
    if (!entry) return;
    if (entry.timeout) clearTimeout(entry.timeout);
    this.memory.delete(key);
    this.totalBytes -= entry.bytes;
  }

  private markUsed(key: string, entry: Entry): void {
    this.memory.delete(key);
    this.memory.set(key, entry);
  }

  private evictOverLimits(): void {
    while (
      (this.maxEntries > 0 && this.memory.size > this.maxEntries) ||
      (this.maxBytes > 0 && this.totalBytes > this.maxBytes)
    ) {
      const oldest = this.memory.keys().next();
      if (oldest.done) return;
      this.remove(oldest.value);
    }
  }

  /** Periodically remove expired keys to keep memory tidy */
  private sweep(): void {
    const now = Date.now();
    for (const [generationKey, renewed] of this.generations) {
      if (renewed.expiresAt !== undefined && renewed.expiresAt <= now) this.generations.delete(generationKey);
    }
    for (const [key, entry] of this.memory) {
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) {
        this.remove(key);
      }
    }
  }
}
