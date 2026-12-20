/**
 * Rate Limiting Types
 */

import type { PartitionKey } from '../partition-key/types';

/**
 * Rate limiting configuration.
 * Uses sliding window counter algorithm.
 */
export interface RateLimitConfig {
  /** Maximum number of requests allowed within the window. */
  maxRequests: number;
  /** Time window in milliseconds. @default 60_000 */
  windowMs?: number;
  /** Partition key strategy. @default 'global' */
  partitionBy?: PartitionKey;
}

/** The server-wide rate limit: a rate limit that may also count requests without a verified caller per IP. */
export interface GlobalRateLimitConfig extends RateLimitConfig {
  /**
   * With `partitionBy` `'session'`, `'userId'`, `'tenant'` or `'grantEntry'`, a request that has no verified caller counts
   * under its client IP (`'ip'`), or is not counted (`'none'`). With `'none'`, an MCP request without a verified caller
   * still counts as in 1.x, under the partition's fallback key. @default 'ip'
   */
  unauthenticated?: 'ip' | 'none';
}

/**
 * Result from a rate limiter check.
 */
export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetMs: number;
  retryAfterMs?: number;
}
