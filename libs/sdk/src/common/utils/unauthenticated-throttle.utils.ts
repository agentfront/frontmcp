import type { GuardManager, PartitionKey } from '@frontmcp/guard';

/** Whether `throttle.global` counts requests without a verified caller under their client IP: unless `unauthenticated: 'none'`. */
export function countsUnauthenticatedByIp(config: GuardManager['config']['global']): boolean {
  return config !== undefined && config.unauthenticated !== 'none' && partitionsByVerifiedCaller(config.partitionBy);
}

/** Whether a partition names a caller only once the request is verified: `'session'`, `'userId'`, `'tenant'`, `'grantEntry'`. */
export function partitionsByVerifiedCaller(partitionBy: PartitionKey | undefined): boolean {
  return (
    partitionBy === 'session' || partitionBy === 'userId' || partitionBy === 'tenant' || partitionBy === 'grantEntry'
  );
}
