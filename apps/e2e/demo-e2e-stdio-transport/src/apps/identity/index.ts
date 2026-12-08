import { App } from '@frontmcp/sdk';

import AdminReportTool from './tools/admin-report.tool';
import ContextCallerTool from './tools/context-caller.tool';
import WhoamiTool from './tools/whoami.tool';

@App({
  name: 'Identity',
  description: 'Reports who a stdio caller is',
  tools: [WhoamiTool, AdminReportTool, ContextCallerTool],
})
export class IdentityApp {}
