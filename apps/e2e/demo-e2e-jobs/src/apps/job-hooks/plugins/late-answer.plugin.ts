import { JobHook, Plugin, type FlowCtxOf } from '@frontmcp/sdk';

/**
 * Replaces the answer of `late-answered` once `finalize` settled it, of `skip-answered` without running `finalize`,
 * and of `replaced-stuck` after `execute`, as a plugin rewriting results would.
 */
@Plugin({ name: 'late-answer', description: 'Answers jobs in place of their own results' })
export default class LateAnswerPlugin {
  @JobHook.Around('execute')
  async replaceAfterExecute(flowCtx: FlowCtxOf<'jobs:execute-job'>, next: () => Promise<void>) {
    await next();
    if (flowCtx.state.job?.name === 'replaced-stuck') flowCtx.respond({ result: {}, logs: [] });
  }

  @JobHook.Around('finalize')
  async replace(flowCtx: FlowCtxOf<'jobs:execute-job'>, next: () => Promise<void>) {
    if (flowCtx.state.job?.name === 'skip-answered') return flowCtx.respond({ result: { hours: 'four' }, logs: [] });
    await next();
    if (flowCtx.state.job?.name === 'late-answered') flowCtx.respond({ result: { hours: 4 }, logs: [] });
  }
}
