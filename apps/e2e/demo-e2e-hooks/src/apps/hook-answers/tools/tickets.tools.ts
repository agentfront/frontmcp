import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

import { closeLog } from '../data/close-log';
import { FixedToolsListFlow, UntypedAnswerFlow } from '../flows/custom.flows';

@Tool({
  name: 'get_ticket',
  description: 'One ticket; pinned tickets are answered by a hook',
  inputSchema: { id: z.string() },
  outputSchema: { id: z.string(), status: z.string() },
})
export class GetTicketTool extends ToolContext {
  async execute({ id }: { id: string }) {
    return { id, status: 'from-execute' };
  }
}

@Tool({ name: 'ticket_status', description: 'A status a hook answers from its cache', inputSchema: {} })
export class TicketStatusTool extends ToolContext {
  async execute(): Promise<string> {
    throw new Error('the hook answers for this tool');
  }
}

@Tool({ name: 'run_untyped_flow', description: 'Runs a custom flow without outputSchema', inputSchema: {} })
export class RunUntypedFlowTool extends ToolContext {
  async execute() {
    await this.scope.registryFlows(UntypedAnswerFlow);
    return { answer: await this.scope.runFlowForOutput('e2e:untyped-answer', { ticket: 'T-1' }) };
  }
}

@Tool({ name: 'replace_tools_list', description: 'Registers a flow named tools:list-tools', inputSchema: {} })
export class ReplaceToolsListTool extends ToolContext {
  async execute() {
    await this.scope.registryFlows(FixedToolsListFlow);
    return { replaced: true };
  }
}

@Tool({ name: 'export_tickets', description: 'Reports progress while it exports', inputSchema: {} })
export class ExportTicketsTool extends ToolContext {
  async execute() {
    closeLog.record('tool:start');
    await this.progress(1, 2);
    closeLog.record('tool:end');
    return { exported: true };
  }
}

@Tool({ name: 'get_close_log', description: 'What ran during the last export_tickets request', inputSchema: {} })
export class GetCloseLogTool extends ToolContext {
  async execute() {
    return { ran: closeLog.take() };
  }
}
