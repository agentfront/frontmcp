// AUTO-GENERATED from Zod schemas — do not edit manually.
// Run: npx tsx scripts/generate-schema-types.mjs
// Source: scripts/generate-schema-types.mjs

import type { PartitionKey } from '../partition-key/types';

/**
 * Input type for concurrency control configuration.
 * All fields are optional for IDE autocomplete; required fields
 * are validated at runtime by concurrencyConfigSchema.
 */
export interface ConcurrencyConfigInput {
  /** Maximum number of concurrent executions allowed. */
  maxConcurrent?: number;
  /**
   * Maximum time in ms to wait in queue (0 = no wait).
   * @default 0
   */
  queueTimeoutMs?: number;
  /**
   * Partition key strategy.
   * @default "global"
   */
  partitionBy?: PartitionKey;
}

/**
 * Input type for rate limiting configuration.
 * All fields are optional for IDE autocomplete; required fields
 * are validated at runtime by rateLimitConfigSchema.
 */
export interface RateLimitConfigInput {
  /** Maximum number of requests allowed within the window. */
  maxRequests?: number;
  /**
   * Time window in milliseconds.
   * @default 60000
   */
  windowMs?: number;
  /**
   * Partition key strategy.
   * @default "global"
   */
  partitionBy?: PartitionKey;
}

/**
 * Input type for the global rate limit configuration.
 * All fields are optional for IDE autocomplete; required fields
 * are validated at runtime by globalRateLimitConfigSchema.
 */
export interface GlobalRateLimitConfigInput {
  /** Maximum number of requests allowed within the window. */
  maxRequests?: number;
  /**
   * Time window in milliseconds.
   * @default 60000
   */
  windowMs?: number;
  /**
   * Partition key strategy.
   * @default "global"
   */
  partitionBy?: PartitionKey;
  /** With partitionBy 'session', 'userId', 'tenant' or 'grantEntry', a request that has no verified caller counts under its client IP ('ip', the default), or is not counted ('none'). With 'none', an MCP request without a verified caller still counts as in 1.x, under the partition's fallback key. */
  unauthenticated?: 'ip' | 'none';
}

/**
 * Input type for timeout configuration.
 * All fields are optional for IDE autocomplete; required fields
 * are validated at runtime by timeoutConfigSchema.
 */
export interface TimeoutConfigInput {
  /** Maximum execution time in milliseconds. */
  executeMs?: number;
}

/**
 * Input type for IP filtering configuration.
 * All fields are optional for IDE autocomplete; required fields
 * are validated at runtime by ipFilterConfigSchema.
 */
export interface IpFilterConfigInput {
  /** IP addresses or CIDR ranges to allow. Refuses no other address unless defaultAction is 'deny'. */
  allowList?: Array<string>;
  /** IP addresses or CIDR ranges to always block. */
  denyList?: Array<string>;
  /**
   * Default action when IP matches neither list, or no client IP is known and there is no deny list.
   * @default "allow"
   */
  defaultAction?: 'allow' | 'deny';
  /**
   * Read the client IP from X-Forwarded-For, behind trustedProxyDepth trusted proxies, as FRONTMCP_TRUST_PROXY does. false leaves the decision to FRONTMCP_TRUST_PROXY.
   * @default false
   */
  trustProxy?: boolean;
  /**
   * How many proxies in front of the server append to X-Forwarded-For; read when trustProxy is true (else FRONTMCP_TRUSTED_PROXY_DEPTH).
   * @default 1
   */
  trustedProxyDepth?: number;
}

/**
 * Input type for guard system configuration.
 * All fields are optional for IDE autocomplete; required fields
 * are validated at runtime by guardConfigSchema.
 */
export interface GuardConfigInput {
  /** Whether the guard system is enabled. */
  enabled?: boolean;
  /** Storage backend configuration. */
  storage?: Record<string, unknown>;
  /** Key prefix for all storage keys. A FrontMCP server uses one that names it unless this is set. */
  keyPrefix?: string;
  /** Global rate limit applied to all requests. */
  global?: GlobalRateLimitConfigInput;
  /** Global concurrency limit. */
  globalConcurrency?: ConcurrencyConfigInput;
  /** Default rate limit for entities without explicit config. */
  defaultRateLimit?: RateLimitConfigInput;
  /** Default concurrency for entities without explicit config. */
  defaultConcurrency?: ConcurrencyConfigInput;
  /** Default timeout for entity execution. */
  defaultTimeout?: TimeoutConfigInput;
  /** IP filtering configuration. */
  ipFilter?: IpFilterConfigInput;
}
