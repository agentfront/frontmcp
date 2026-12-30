// file: libs/sdk/src/skill/cache/skill-http-cache.holder.ts

/**
 * Singleton holder for skill HTTP cache instances.
 *
 * This provides a way to share cache instances across flows
 * without requiring full scope integration.
 *
 * @module skill/cache/skill-http-cache.holder
 */

import type { ScopeEntry } from '../../common/index.js';
import { createSkillHttpCache } from './skill-http-cache.factory.js';
import { MemorySkillHttpCache, type SkillHttpCache } from './skill-http-cache.js';

/** The cache of each scope, also while it is made: two servers in one process can have scopes of one id. */
let cacheByScope = new WeakMap<ScopeEntry, Promise<SkillHttpCache>>();

/** The caches made for the scopes of an id. */
const cachesById = new Map<string, Set<SkillHttpCache>>();

/**
 * Get or create a skill HTTP cache for a scope.
 *
 * @param scope - The scope entry
 * @returns Cache instance (may be shared with other flows in same scope)
 */
export async function getSkillHttpCache(scope: ScopeEntry): Promise<SkillHttpCache | null> {
  const skillsConfig = scope.metadata.skillsConfig;
  const cacheConfig = skillsConfig?.cache;

  // Return null if caching is disabled
  if (!cacheConfig?.enabled) {
    return null;
  }

  const existing = cacheByScope.get(scope);
  if (existing) return existing;

  const created = createCacheForScope(scope, cacheConfig);
  cacheByScope.set(scope, created);
  const cache = await created;
  const { id } = scope.metadata;
  cachesById.set(id, (cachesById.get(id) ?? new Set()).add(cache));
  return cache;
}

/**
 * Cache configuration type from SkillsConfigOptions.
 *
 * Supports 'redis' (uses ioredis under the hood) and 'vercel-kv' providers.
 */
interface CacheConfig {
  enabled?: boolean;
  redis?: {
    provider: 'redis' | 'vercel-kv' | '@vercel/kv';
    host?: string;
    port?: number;
    password?: string;
    db?: number;
  };
  ttlMs?: number;
  keyPrefix?: string;
}

/**
 * Create a cache instance for a scope.
 */
async function createCacheForScope(
  { metadata: { id: scopeId, info }, logger }: ScopeEntry,
  cacheConfig: CacheConfig,
): Promise<SkillHttpCache> {
  try {
    const { cache } = await createSkillHttpCache({
      redis: cacheConfig.redis,
      ttlMs: cacheConfig.ttlMs,
      keyPrefix: cacheConfig.keyPrefix ?? `frontmcp:skills:${info?.name ?? 'server'}:${scopeId}:cache:`,
      logger,
    });
    return cache;
  } catch (error) {
    // Log warning when falling back to memory cache due to Redis error
    // This helps identify configuration issues in production
    console.warn(
      `[SkillHttpCache] Failed to create Redis cache for scope "${scopeId}", falling back to memory cache:`,
      error instanceof Error ? error.message : String(error),
    );
    return new MemorySkillHttpCache(cacheConfig.ttlMs ?? 60000);
  }
}

/**
 * Invalidate cache for a scope.
 *
 * @param scopeId - Scope identifier
 */
export async function invalidateScopeCache(scopeId: string): Promise<void> {
  for (const cache of cachesById.get(scopeId) ?? []) await cache.invalidateAll();
}

/**
 * Invalidate a specific skill in a scope's cache.
 *
 * @param scopeId - Scope identifier
 * @param skillId - Skill identifier
 */
export async function invalidateSkillInCache(scopeId: string, skillId: string): Promise<void> {
  for (const cache of cachesById.get(scopeId) ?? []) await cache.invalidateSkill(skillId);
}

/**
 * Dispose all caches (for testing/cleanup).
 */
export async function disposeAllCaches(): Promise<void> {
  for (const caches of cachesById.values()) {
    for (const cache of caches) await cache.dispose();
  }
  cachesById.clear();
  cacheByScope = new WeakMap();
}
