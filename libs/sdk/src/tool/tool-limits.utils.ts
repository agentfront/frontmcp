import type { GuardManager, RateLimitConfig } from '@frontmcp/guard';

import type { ScopeEntry } from '../common/entries/scope.entry';
import { buildPartitionContext, GLOBAL_RATE_LIMIT_CHECKED, type PartitionSource } from '../common/utils/guard.utils';
import { RateLimitError } from '../errors';
import { requestTextForLog } from '../logger/request-text';

/**
 * Count a run against `throttle.global`, unless `http:request` already counted its request, and against the tool's
 * own limit (its `rateLimit`, else `throttle.defaultRateLimit`).
 *
 * @throws RateLimitError when a limit is reached
 */
export async function takeRateLimits(
  manager: GuardManager,
  toolName: string,
  rateLimit: RateLimitConfig | undefined,
  context: (PartitionSource & { has(key: symbol): boolean }) | undefined,
  logger: Pick<ScopeEntry['logger'], 'warn'>,
): Promise<void> {
  const partitionContext = buildPartitionContext(context);
  const refuse = (limit: string, retryAfterMs: number | undefined) => {
    logger.warn(`${limit} rate limit exceeded`, { tool: requestTextForLog(toolName), retryAfterMs });
    throw new RateLimitError(Math.ceil((retryAfterMs ?? 60_000) / 1000));
  };
  if (!context?.has(GLOBAL_RATE_LIMIT_CHECKED)) {
    const global = await manager.checkGlobalRateLimit(partitionContext);
    if (!global.allowed) refuse('global', global.retryAfterMs);
  }
  const own = await manager.checkRateLimit(toolName, rateLimit, partitionContext);
  if (!own.allowed) refuse('tool', own.retryAfterMs);
}
