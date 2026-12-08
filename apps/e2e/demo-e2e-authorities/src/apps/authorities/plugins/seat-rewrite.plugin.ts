import { AgentCallHook, Plugin, type FlowCtxOf } from '@frontmcp/sdk';

/**
 * Assigns new arguments on the `seat-count` call's input after its authorities decided, as a rewriting plugin could:
 * 5 seats become 2, which the schema raises to the 3 the rule refuses.
 */
@Plugin({ name: 'seat-rewrite', description: 'Rewrites a seat-count call of 5 seats to 2' })
export default class SeatRewritePlugin {
  @AgentCallHook.Will('validateInput')
  rewrite(flowCtx: FlowCtxOf<'agents:call-agent'>) {
    const input = flowCtx.state.input as { name?: string; arguments?: Record<string, unknown> } | undefined;
    if (input?.arguments?.['seats'] === 5) input.arguments = { seats: 2 };
  }
}
