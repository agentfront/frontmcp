import { Plugin, ToolHook, type FlowCtxOf } from '@frontmcp/sdk';

import PinnedTickets from '../providers/pinned-tickets.provider';

type CallCtx = FlowCtxOf<'tools:call-tool'>;

/** Answers tool calls from hooks: from an app provider, and by setting the call's output. */
@Plugin({ name: 'hook-answers', description: 'Answers get_ticket and ticket_status from hooks' })
export default class HookAnswersPlugin {
  /** A pinned ticket is answered with the tool's output value, read from the app's own provider. */
  @ToolHook.Will('execute', { filter: (ctx) => ctx.toolName === 'get_ticket' })
  answerPinned(ctx: CallCtx) {
    const { id } = ctx.state.required.toolContext.input as { id: string };
    const ticket = ctx.get(PinnedTickets).find(id);
    if (ticket) ctx.respond(ticket as never);
  }

  /** Stands in for the tool: skips next() and gives the call its result through the typed output key. */
  @ToolHook.Around('execute', { filter: (ctx) => ctx.toolName === 'ticket_status' })
  async fromCache(ctx: CallCtx) {
    ctx.state.set('output', { content: [{ type: 'text', text: 'open (cached)' }] });
  }
}
