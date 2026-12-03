import { App } from '@frontmcp/sdk';

import HookAnswersPlugin from './plugins/hook-answers.plugin';
import PinnedTickets from './providers/pinned-tickets.provider';
import {
  ExportTicketsTool,
  GetCloseLogTool,
  GetTicketTool,
  ReplaceToolsListTool,
  RunUntypedFlowTool,
  TicketStatusTool,
} from './tools/tickets.tools';

@App({
  id: 'hook-answers',
  name: 'hook-answers',
  providers: [PinnedTickets],
  plugins: [HookAnswersPlugin],
  tools: [
    GetTicketTool,
    TicketStatusTool,
    RunUntypedFlowTool,
    ReplaceToolsListTool,
    ExportTicketsTool,
    GetCloseLogTool,
  ],
})
export class HookAnswersApp {}
