/**
 * Partition Key Types
 */

/**
 * Built-in partition key strategies.
 * - 'ip': partition by client IP
 * - 'session': partition by session ID; a caller without a user and a session counts under its client IP
 * - 'userId': partition by authenticated user ID (with the caller's tenant, when the server sets `auth.tenant`); a
 *   caller without a user counts under its client IP, in a session or without one
 * - 'tenant': partition by the caller's tenant (`auth.tenant`); callers without one share one partition
 * - 'caller': partition by the authenticated user (with the tenant), else by client IP
 * - 'grantEntry': partition by the `auth.assertionGrants` entry a workload token was issued under; other callers share one
 * - 'global': no partition — shared limit across all callers
 */
export type PartitionKeyStrategy = 'ip' | 'session' | 'userId' | 'tenant' | 'caller' | 'grantEntry' | 'global';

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
  /** The `auth.assertionGrants` entry id of a workload token this server issued */
  grantEntry?: string;
}

/**
 * Partition key configuration — either a built-in strategy or a custom function.
 */
export type PartitionKey = PartitionKeyStrategy | CustomPartitionKeyFn;
