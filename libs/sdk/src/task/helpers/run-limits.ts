import type { SemaphoreTicket } from '@frontmcp/guard';

import type { ScopeEntry } from '../../common/entries/scope.entry';
import type { ToolEntry } from '../../common/entries/tool.entry';
import { acquireConcurrencySlots, buildPartitionContext } from '../../common/utils/guard.utils';
import { lookupTool } from '../../common/utils/tool-lookup.utils';
import { contextStorageOf } from '../../context/frontmcp-context-storage';
import { takeRateLimits } from '../../tool/tool-limits.utils';
import type { TaskRecord } from '../task.types';

/**
 * Take the place of a task's run in the server's limits for a worker process, which holds none of them: the rate
 * limits, then a concurrency slot, which the ticket gives back. Undefined for a server without limits.
 *
 * @throws RateLimitError, ConcurrencyLimitError or QueueTimeoutError when a limit refuses the run
 */
export function takeRunLimits(
  scope: ScopeEntry,
  record: TaskRecord,
  tool: Pick<ToolEntry, 'metadata'> | undefined = lookupTool(scope, String(record.request.params['name'])),
): Promise<SemaphoreTicket | undefined> | undefined {
  const manager = scope.rateLimitManager;
  if (!manager || !tool) return undefined;
  const context = contextStorageOf(scope)?.getStore();
  const { name, rateLimit, concurrency } = tool.metadata;
  return (async () => {
    await takeRateLimits(manager, name, rateLimit, context, scope.logger);
    return acquireConcurrencySlots(manager, name, concurrency, buildPartitionContext(context));
  })();
}
