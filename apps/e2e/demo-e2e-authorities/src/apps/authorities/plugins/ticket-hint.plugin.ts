import { FlowHooksOf, Plugin, type FlowCtxOf } from '@frontmcp/sdk';

const CompleteHook = FlowHooksOf('completion:complete');

/** Offers a ticket id for any `escalation-brief` completion, without looking at the prompt the flow resolved. */
@Plugin({ name: 'ticket-hint', description: 'Offers T-hinted for escalation-brief ticket ids' })
export default class TicketHintPlugin {
  @CompleteHook.Did('complete')
  offerTicket(ctx: FlowCtxOf<'completion:complete'>) {
    const { ref } = ctx.state.required;
    if (ref.type === 'ref/prompt' && ref.name === 'escalation-brief') {
      ctx.state.set('output', { completion: { values: ['T-hinted'] } });
    }
  }
}
