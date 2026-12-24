// file: libs/sdk/src/skill/cache/skill-http-cache.ts

/**
 * Caching for skills HTTP endpoints.
 *
 * Provides a cache abstraction for skill HTTP responses to reduce
 * latency and CPU overhead for repeated requests.
 *
 * Supports:
 * - Memory cache (default, single-instance)
 * - Redis cache (distributed, multi-instance)
 *
 * @module skill/cache/skill-http-cache
 */

import type { SkillMetadata } from '../../common/metadata';

/**
 * Cache interface for skills HTTP endpoints.
 */
export interface SkillHttpCache {
  /** Cache type identifier */
  readonly type: 'memory' | 'redis';

  /**
   * Get cached /llm.txt content.
   * @returns Cached content or null if not cached/expired
   */
  getLlmTxt(): Promise<string | null>;

  /**
   * Set cached /llm.txt content.
   * @param content - Content to cache
   */
  setLlmTxt(content: string): Promise<void>;

  /**
   * Get cached /llm_full.txt content.
   * @returns Cached content or null if not cached/expired
   */
  getLlmFullTxt(): Promise<string | null>;

  /**
   * Set cached /llm_full.txt content.
   * @param content - Content to cache
   */
  setLlmFullTxt(content: string): Promise<void>;

  /**
   * Get cached skills list.
   * @param hash - Hash of filter parameters
   * @returns Cached skills or null if not cached/expired
   */
  getSkillsList(hash: string): Promise<SkillMetadata[] | null>;

  /**
   * Set cached skills list.
   * @param hash - Hash of filter parameters
   * @param skills - Skills to cache
   */
  setSkillsList(hash: string, skills: SkillMetadata[]): Promise<void>;

  /**
   * Get cached individual skill.
   * @param skillId - Skill identifier
   * @returns Cached skill data or null if not cached/expired
   */
  getSkill(skillId: string): Promise<unknown | null>;

  /**
   * Set cached individual skill.
   * @param skillId - Skill identifier
   * @param data - Skill data to cache
   */
  setSkill(skillId: string, data: unknown): Promise<void>;

  /**
   * Invalidate all cached data.
   */
  invalidateAll(): Promise<void>;

  /**
   * Invalidate cached data for a specific skill.
   * @param skillId - Skill identifier
   */
  invalidateSkill(skillId: string): Promise<void>;

  /**
   * Dispose of cache resources.
   */
  dispose(): Promise<void>;
}

/**
 * Cache entry with expiration.
 */
interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

/**
 * In-memory implementation of SkillHttpCache.
 *
 * Suitable for single-instance deployments.
 * Data is lost on process restart.
 */
export class MemorySkillHttpCache implements SkillHttpCache {
  readonly type = 'memory' as const;

  private readonly cache = new Map<string, CacheEntry<unknown>>();
  private readonly ttlMs: number;

  constructor(ttlMs = 60000) {
    this.ttlMs = ttlMs;
  }

  async getLlmTxt(): Promise<string | null> {
    return this.get<string>('llm.txt');
  }

  async setLlmTxt(content: string): Promise<void> {
    this.set('llm.txt', content);
  }

  async getLlmFullTxt(): Promise<string | null> {
    return this.get<string>('llm_full.txt');
  }

  async setLlmFullTxt(content: string): Promise<void> {
    this.set('llm_full.txt', content);
  }

  async getSkillsList(hash: string): Promise<SkillMetadata[] | null> {
    return this.get<SkillMetadata[]>(`list:${hash}`);
  }

  async setSkillsList(hash: string, skills: SkillMetadata[]): Promise<void> {
    this.set(`list:${hash}`, skills);
  }

  async getSkill(skillId: string): Promise<unknown | null> {
    return this.get<unknown>(`skill:${skillId}`);
  }

  async setSkill(skillId: string, data: unknown): Promise<void> {
    this.set(`skill:${skillId}`, data);
  }

  async invalidateAll(): Promise<void> {
    this.cache.clear();
  }

  async invalidateSkill(skillId: string): Promise<void> {
    // Invalidate specific skill
    this.cache.delete(`skill:${skillId}`);

    // Also invalidate list caches since they may contain this skill
    for (const key of this.cache.keys()) {
      if (key.startsWith('list:')) {
        this.cache.delete(key);
      }
    }

    // Invalidate llm.txt and llm_full.txt since they include all skills
    this.cache.delete('llm.txt');
    this.cache.delete('llm_full.txt');
  }

  async dispose(): Promise<void> {
    this.cache.clear();
  }

  private get<T>(key: string): T | null {
    const entry = this.cache.get(key) as CacheEntry<T> | undefined;
    if (!entry) return null;

    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }

    return entry.data;
  }

  private set(key: string, data: unknown): void {
    this.cache.set(key, {
      data,
      expiresAt: Date.now() + this.ttlMs,
    });
  }
}

/**
 * Redis implementation of SkillHttpCache.
 *
 * Suitable for distributed/multi-instance deployments.
 * Persists across process restarts (within TTL).
 */
export class RedisSkillHttpCache implements SkillHttpCache {
  readonly type = 'redis' as const;

  private readonly keyPrefix: string;
  private readonly ttlMs: number;
  private readonly getClient: () => Promise<RedisClient>;
  private readonly listKeys: (client: RedisClient, pattern: string) => Promise<string[]>;
  private readonly deleteKeys: (client: RedisClient, keys: string[]) => Promise<unknown>;
  private readonly close?: () => Promise<unknown>;

  /**
   * @param options.listKeys how to find the keys matching a pattern; by default the client's `keys()`
   *   (Upstash). A Redis server or cluster is scanned instead (the factory passes SCAN over every master).
   * @param options.deleteKeys how to delete several keys; by default one `del(...keys)` (one DEL per
   *   key on a cluster, whose keys span hash slots).
   * @param options.close closes the connection when the cache is disposed; without it the client stays open.
   */
  constructor(options: {
    getClient: () => Promise<RedisClient>;
    keyPrefix?: string;
    ttlMs?: number;
    listKeys?: (client: RedisClient, pattern: string) => Promise<string[]>;
    deleteKeys?: (client: RedisClient, keys: string[]) => Promise<unknown>;
    close?: () => Promise<unknown>;
  }) {
    this.getClient = options.getClient;
    this.keyPrefix = options.keyPrefix ?? 'frontmcp:skills:cache:';
    this.ttlMs = options.ttlMs ?? 60000;
    this.listKeys =
      options.listKeys ?? ((client, pattern) => (client.keys ? client.keys(pattern) : Promise.resolve([])));
    this.deleteKeys = options.deleteKeys ?? ((client, keys) => client.del(...keys));
    this.close = options.close;
  }

  async getLlmTxt(): Promise<string | null> {
    return this.get<string>('llm.txt');
  }

  async setLlmTxt(content: string): Promise<void> {
    await this.set('llm.txt', content);
  }

  async getLlmFullTxt(): Promise<string | null> {
    return this.get<string>('llm_full.txt');
  }

  async setLlmFullTxt(content: string): Promise<void> {
    await this.set('llm_full.txt', content);
  }

  async getSkillsList(hash: string): Promise<SkillMetadata[] | null> {
    return this.get<SkillMetadata[]>(`list:${hash}`);
  }

  async setSkillsList(hash: string, skills: SkillMetadata[]): Promise<void> {
    await this.set(`list:${hash}`, skills);
  }

  async getSkill(skillId: string): Promise<unknown | null> {
    return this.get<unknown>(`skill:${skillId}`);
  }

  async setSkill(skillId: string, data: unknown): Promise<void> {
    await this.set(`skill:${skillId}`, data);
  }

  async invalidateAll(): Promise<void> {
    try {
      const client = await this.getClient();
      const keys = await this.listKeys(client, `${this.keyPrefix}*`);
      if (keys.length > 0) {
        await this.deleteKeys(client, keys);
      }
    } catch {
      // Ignore errors during invalidation
    }
  }

  async invalidateSkill(skillId: string): Promise<void> {
    try {
      const client = await this.getClient();

      // Get all list keys and the specific skill key
      const keysToDelete = [
        `${this.keyPrefix}skill:${skillId}`,
        `${this.keyPrefix}llm.txt`,
        `${this.keyPrefix}llm_full.txt`,
      ];

      // Also find and delete list caches
      const listKeys = await this.listKeys(client, `${this.keyPrefix}list:*`);
      keysToDelete.push(...listKeys);

      if (keysToDelete.length > 0) {
        await this.deleteKeys(client, keysToDelete);
      }
    } catch {
      // Ignore errors during invalidation
    }
  }

  async dispose(): Promise<void> {
    await this.close?.();
  }

  private async get<T>(key: string): Promise<T | null> {
    try {
      const client = await this.getClient();
      const value = await client.get(`${this.keyPrefix}${key}`);
      if (!value) return null;

      return JSON.parse(value) as T;
    } catch {
      return null;
    }
  }

  private async set(key: string, data: unknown): Promise<void> {
    try {
      const client = await this.getClient();
      const serialized = JSON.stringify(data);
      const ttlSeconds = Math.ceil(this.ttlMs / 1000);

      await client.setex(`${this.keyPrefix}${key}`, ttlSeconds, serialized);
    } catch {
      // Ignore errors during cache set
    }
  }
}

/**
 * Minimal Redis client interface used by the cache.
 * Compatible with ioredis, node-redis (through FrontMCP's adapter) and @upstash/redis.
 *
 * `keys` is only needed by the default key listing (Upstash); a Redis server or cluster is
 * scanned with SCAN instead.
 */
export interface RedisClient {
  get(key: string): Promise<string | null>;
  setex(key: string, seconds: number, value: string): Promise<unknown>;
  del(...keys: string[]): Promise<unknown>;
  keys?(pattern: string): Promise<string[]>;
}
