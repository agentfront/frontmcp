import { JobHook, Plugin, type FlowCtxOf } from '@frontmcp/sdk';

/** Replaces the answer of `late-answered` once `finalize` settled it, as a plugin rewriting results would. */
@Plugin({ name: 'late-answer', description: 'Answers late-answered after finalize' })
export default class LateAnswerPlugin {
  @JobHook.Around('finalize')
  async replace(flowCtx: FlowCtxOf<'jobs:execute-job'>, next: () => Promise<void>) {
    await next();
    if (flowCtx.state.job?.name === 'late-answered') flowCtx.respond({ result: { hours: 4 }, logs: [] });
  }
}
