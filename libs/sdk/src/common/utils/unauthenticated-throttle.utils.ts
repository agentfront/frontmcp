import type { GuardManager, PartitionKey } from '@frontmcp/guard';

/** Whether `throttle.global` counts requests without a verified caller under their client IP. */
export function countsUnauthenticatedByIp(config: GuardManager['config']['global']): boolean {
  return config?.unauthenticated === 'ip' && partitionsByVerifiedCaller(config.partitionBy);
}

/** Whether a partition names a caller only once the request is verified: `'session'`, `'userId'`, `'tenant'`, `'grantEntry'`. */
export function partitionsByVerifiedCaller(partitionBy: PartitionKey | undefined): boolean {
  return (
    partitionBy === 'session' || partitionBy === 'userId' || partitionBy === 'tenant' || partitionBy === 'grantEntry'
  );
}

/** The startup warning for a `throttle.global` that leaves requests without a verified caller out of its partitions. */
export function describeUncountedCallers(config: GuardManager['config']['global']): string | undefined {
  if (!config || !partitionsByVerifiedCaller(config.partitionBy) || countsUnauthenticatedByIp(config)) return undefined;
  return (
    `throttle.global.partitionBy is '${String(config.partitionBy)}': requests without a verified caller are not ` +
    'limited per caller. Sign-in, token, client registration, discovery and skills HTTP requests are not counted, ' +
    "and MCP requests without a verified caller share one budget. Set throttle.global.unauthenticated: 'ip' to " +
    'count each of them under its client IP.'
  );
}
