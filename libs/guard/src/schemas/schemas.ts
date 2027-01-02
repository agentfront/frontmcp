/**
 * Zod validation schemas for guard configuration.
 */

import { internalZ as z } from '@frontmcp/lazy-zod';

import { isIpRule } from '../ip-filter';

// ============================================
// Partition Key Schema
// ============================================

export const partitionKeySchema = z.union([
  z.enum(['ip', 'session', 'userId', 'tenant', 'caller', 'grantEntry', 'global']),
  z.custom<
    (ctx: { sessionId: string; clientIp?: string; userId?: string; tenant?: string; grantEntry?: string }) => string
  >((val) => typeof val === 'function'),
]);

// ============================================
// Per-Entity Config Schemas
// ============================================

export const rateLimitConfigSchema = z.object({
  maxRequests: z.number().int().positive().describe('Maximum number of requests allowed within the window.'),
  windowMs: z.number().int().positive().optional().default(60_000).describe('Time window in milliseconds.'),
  partitionBy: partitionKeySchema.optional().default('global').describe('Partition key strategy.'),
});

export const globalRateLimitConfigSchema = rateLimitConfigSchema.extend({
  unauthenticated: z
    .enum(['ip', 'none'])
    .optional()
    .describe(
      "With partitionBy 'session', 'userId', 'tenant' or 'grantEntry', a request that has no verified caller counts under its client IP ('ip', the default), or is not counted ('none'). With 'none', an MCP request without a verified caller still counts as in 1.x, under the partition's fallback key.",
    ),
});

export const concurrencyConfigSchema = z.object({
  maxConcurrent: z.number().int().positive().describe('Maximum number of concurrent executions allowed.'),
  queueTimeoutMs: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .default(0)
    .describe('Maximum time in ms to wait in queue (0 = no wait).'),
  partitionBy: partitionKeySchema.optional().default('global').describe('Partition key strategy.'),
});

export const timeoutConfigSchema = z.object({
  executeMs: z.number().int().positive().describe('Maximum execution time in milliseconds.'),
});

// ============================================
// IP Filter Config Schema
// ============================================

const ipRuleSchema = z
  .string()
  .trim()
  .refine(isIpRule, {
    error: ({ input }) =>
      `"${String(input)}" is not an IP address or CIDR range. Write a range with a prefix length, such as "10.20.0.0/16".`,
  });

export const ipFilterConfigSchema = z.object({
  allowList: z
    .array(ipRuleSchema)
    .optional()
    .describe("IP addresses or CIDR ranges to allow. Refuses no other address unless defaultAction is 'deny'."),
  denyList: z.array(ipRuleSchema).optional().describe('IP addresses or CIDR ranges to always block.'),
  defaultAction: z
    .enum(['allow', 'deny'])
    .optional()
    .default('allow')
    .describe('Default action when IP matches neither list, or no client IP is known and there is no deny list.'),
  trustProxy: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      'Read the client IP from X-Forwarded-For, behind trustedProxyDepth trusted proxies, as FRONTMCP_TRUST_PROXY does. false leaves the decision to FRONTMCP_TRUST_PROXY.',
    ),
  trustedProxyDepth: z
    .number()
    .int()
    .positive()
    .optional()
    .default(1)
    .describe(
      'How many proxies in front of the server append to X-Forwarded-For; read when trustProxy is true (else FRONTMCP_TRUSTED_PROXY_DEPTH).',
    ),
});

// ============================================
// Guard Config Schema (App-Level)
// ============================================

export const guardConfigSchema = z.object({
  enabled: z.boolean().describe('Whether the guard system is enabled.'),
  storage: z.looseObject({}).optional().describe('Storage backend configuration.'),
  keyPrefix: z
    .string()
    .optional()
    .describe('Key prefix for all storage keys. A FrontMCP server uses one that names it unless this is set.'),
  global: globalRateLimitConfigSchema.optional().describe('Global rate limit applied to all requests.'),
  globalConcurrency: concurrencyConfigSchema.optional().describe('Global concurrency limit.'),
  defaultRateLimit: rateLimitConfigSchema
    .optional()
    .describe('Default rate limit for entities without explicit config.'),
  defaultConcurrency: concurrencyConfigSchema
    .optional()
    .describe('Default concurrency for entities without explicit config.'),
  defaultTimeout: timeoutConfigSchema.optional().describe('Default timeout for entity execution.'),
  ipFilter: ipFilterConfigSchema.optional().describe('IP filtering configuration.'),
});
