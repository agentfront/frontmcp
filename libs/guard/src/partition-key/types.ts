/**
 * Partition Key Types
 */

/**
 * Built-in partition key strategies.
 * - 'ip': partition by client IP
 * - 'session': partition by session ID
 * - 'userId': partition by authenticated user ID (with the caller's tenant, when the server sets `auth.tenant`)
 * - 'tenant': partition by the caller's tenant (`auth.tenant`); callers without one share one partition
 * - 'global': no partition — shared limit across all callers
 */
export type PartitionKeyStrategy = 'ip' | 'session' | 'userId' | 'tenant' | 'global';

/**
 * Custom partition key resolver function.
 */
export type CustomPartitionKeyFn = (ctx: PartitionKeyContext) => string;

/**
 * Context provided to custom partition key resolvers.
 */
export interface PartitionKeyContext {
  sessionId: string;
  clientIp?: string;
  /** The signed-in user: its `sub`, or `issuer-principal:<issuer>:<sub>` for a user of another issuer than the server's own */
  userId?: string;
  /** The caller's tenant, when the server sets `auth.tenant` and the caller's token names one */
  tenant?: string;
}

/**
 * Partition key configuration — either a built-in strategy or a custom function.
 */
export type PartitionKey = PartitionKeyStrategy | CustomPartitionKeyFn;
