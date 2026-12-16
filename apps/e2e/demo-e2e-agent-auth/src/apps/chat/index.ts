import { App } from '@frontmcp/sdk';

import AdminReportTool from './tools/admin-report.tool';
import CounterTool from './tools/counter.tool';
import NoteTool from './tools/note.tool';
import PrincipalTool from './tools/principal.tool';
import WhoamiTool from './tools/whoami.tool';

@App({
  name: 'Chat',
  description: 'Reports who an agent acts for',
  tools: [WhoamiTool, PrincipalTool, AdminReportTool, CounterTool, NoteTool],
})
export class ChatApp {}
