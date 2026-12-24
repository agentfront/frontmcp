// file: libs/sdk/src/skill/cache/skill-http-cache.holder.ts

/**
 * Singleton holder for skill HTTP cache instances.
 *
 * This provides a way to share cache instances across flows
 * without requiring full scope integration.
 *
 * @module skill/cache/skill-http-cache.holder
 */

import { startSharedWork } from '@frontmcp/utils';

import type { FrontMcpLogger, ScopeEntry } from '../../common/index.js';
import { createSkillHttpCache } from './skill-http-cache.factory.js';
import { MemorySkillHttpCache, type SkillHttpCache } from './skill-http-cache.js';

/** Each scope's cache, by the scope itself: the scopes of two servers in one process can have the same id. */
const caches = new Map<ScopeEntry, Promise<SkillHttpCache>>();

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

  let cache = caches.get(scope);
  if (!cache) {
    cache = startSharedWork(() => createCacheForScope(scope.metadata.id, cacheConfig, scope.logger));
    caches.set(scope, cache);
    scope.onDispose(async () => {
      const kept = await caches.get(scope);
      caches.delete(scope);
      await kept?.dispose();
    });
  }
  return cache;
}

/**
 * Cache configuration type from SkillsConfigOptions.
 *
 * Supports 'redis' (uses ioredis under the hood) and 'upstash' providers.
 */
interface CacheConfig {
  enabled?: boolean;
  redis?: {
    provider: 'redis' | 'upstash';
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
  scopeId: string,
  cacheConfig: CacheConfig,
  logger: FrontMcpLogger,
): Promise<SkillHttpCache> {
  try {
    const { cache } = await createSkillHttpCache({
      redis: cacheConfig.redis,
      ttlMs: cacheConfig.ttlMs,
      keyPrefix: cacheConfig.keyPrefix ?? `frontmcp:skills:${scopeId}:cache:`,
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

function cachesOf(scopeId: string): Promise<SkillHttpCache[]> {
  return Promise.all([...caches].filter(([scope]) => scope.metadata.id === scopeId).map(([, cache]) => cache));
}

/**
 * Invalidate cache for a scope.
 *
 * @param scopeId - Scope identifier
 */
export async function invalidateScopeCache(scopeId: string): Promise<void> {
  for (const cache of await cachesOf(scopeId)) await cache.invalidateAll();
}

/**
 * Invalidate a specific skill in a scope's cache.
 *
 * @param scopeId - Scope identifier
 * @param skillId - Skill identifier
 */
export async function invalidateSkillInCache(scopeId: string, skillId: string): Promise<void> {
  for (const cache of await cachesOf(scopeId)) await cache.invalidateSkill(skillId);
}

/**
 * Dispose all caches (for testing/cleanup).
 */
export async function disposeAllCaches(): Promise<void> {
  for (const cache of await Promise.all(caches.values())) await cache.dispose();
  caches.clear();
}
