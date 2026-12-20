/**
 * A webhook channel whose `onEvent()` reads its request context and calls tools, so a test can see what an event
 * raised outside any request gets: its own context, one session for all its tool calls, and an anonymous caller.
 */
import { Channel, ChannelContext, Tool, ToolContext, type ChannelNotification } from '@frontmcp/sdk';

/** What `onEvent()` saw for each ticket, newest last (read with `get-ticket-intake-log`). */
export const ticketIntakeLog: Array<Record<string, unknown>> = [];

/** Reports the caller a tool call runs as. */
@Tool({ name: 'ticket-caller', description: 'Report the session and caller a tool call runs as', inputSchema: {} })
export class TicketCallerTool extends ToolContext {
  async execute(_input: Record<string, never>) {
    return { sessionId: this.context.sessionId, anonymous: this.auth.isAnonymous, roles: [...this.auth.roles] };
  }
}

/** Only an admin may close a ticket. */
@Tool({
  name: 'close-ticket',
  description: 'Close a ticket (admins only)',
  inputSchema: {},
  authorities: { roles: { any: ['admin'] } },
})
export class CloseTicketTool extends ToolContext {
  async execute(_input: Record<string, never>) {
    return { closed: true };
  }
}

@Tool({ name: 'get-ticket-intake-log', description: 'What onEvent() saw for each ticket', inputSchema: {} })
export class GetTicketIntakeLogTool extends ToolContext {
  async execute(_input: Record<string, never>) {
    return { entries: ticketIntakeLog };
  }
}

@Channel({
  name: 'ticket-intake',
  description: 'New support tickets from the help desk',
  source: { type: 'webhook', path: '/hooks/tickets', public: true },
})
export class TicketIntakeChannel extends ChannelContext {
  async onEvent(payload: unknown): Promise<ChannelNotification> {
    const { body } = payload as { body: { title?: string } };
    const first = await this.callTool('ticket-caller', {});
    const second = await this.callTool('ticket-caller', {});
    // A refused call throws, as it does from a tool
    const closeRefused = await this.callTool('close-ticket', {}).then(
      (result) => result.isError === true,
      () => true,
    );
    ticketIntakeLog.push({
      requestId: this.context.requestId,
      sessionId: this.context.sessionId,
      traceId: this.context.traceContext.traceId,
      anonymous: this.auth.isAnonymous,
      callers: [first.structuredContent, second.structuredContent],
      closeRefused,
    });
    return { content: `New ticket: ${body.title ?? 'untitled'}` };
  }
}
