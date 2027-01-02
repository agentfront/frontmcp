// file: libs/sdk/src/front-mcp/production-throttle.ts

import type { GuardConfig } from '@frontmcp/guard';
import { getRuntimeContext, isProduction } from '@frontmcp/utils';

/** The server-wide limits a production server that serves HTTP gets unless `throttle` sets its own. */
export const PRODUCTION_THROTTLE_DEFAULTS = {
  /** 600 requests a minute per caller: the signed-in user, else the client IP. */
  global: { maxRequests: 600, windowMs: 60_000, partitionBy: 'caller' },
  /** 20 tool and agent calls at once per caller, refused past that without queueing. */
  globalConcurrency: { maxConcurrent: 20, queueTimeoutMs: 0, partitionBy: 'caller' },
} as const satisfies Pick<GuardConfig, 'global' | 'globalConcurrency'>;

/**
 * Give a production server that serves HTTP a server-wide rate and concurrency limit per caller: `throttle.global`
 * and `throttle.globalConcurrency` default to {@link PRODUCTION_THROTTLE_DEFAULTS} unless `throttle.enabled` is
 * `false`. A server on a Unix socket gets them too; its callers have no address, so those without a user share one count.
 * Development, tests, a server in a browser page and in-process entries are left as configured.
 */
export function applyProductionThrottle(
  config: { throttle?: Partial<GuardConfig> },
  runtime = getRuntimeContext().runtime,
): void {
  if (!isProduction() || config.throttle?.enabled === false || runtime === 'browser') return;
  config.throttle = {
    ...config.throttle,
    enabled: true,
    global: config.throttle?.global ?? { ...PRODUCTION_THROTTLE_DEFAULTS.global },
    globalConcurrency: config.throttle?.globalConcurrency ?? { ...PRODUCTION_THROTTLE_DEFAULTS.globalConcurrency },
  };
}
