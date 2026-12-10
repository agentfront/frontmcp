import { JobHook, Plugin, type FlowCtxOf } from '@frontmcp/sdk';

import { durableLog } from '../jobs/durable.jobs';

/** Holds the answer of `held-after-finalize` after `finalize` settled it, then answers with a receipt added. */
@Plugin({ name: 'hold-answer', description: 'Holds a job answer after finalize, as a slow audit hook would' })
export default class HoldAnswerPlugin {
  @JobHook.Around('finalize')
  async hold(flowCtx: FlowCtxOf<'jobs:execute-job'>, next: () => Promise<void>) {
    await next();
    if (flowCtx.state.job?.name !== 'held-after-finalize') return;
    const { tag, holdMs } = flowCtx.state.parsedInput as { tag: string; holdMs: number };
    durableLog.push(`${tag}:held`);
    await new Promise((resolve) => setTimeout(resolve, holdMs));
    flowCtx.respond({ result: { answered: true, receipt: true }, logs: [] });
  }
}
