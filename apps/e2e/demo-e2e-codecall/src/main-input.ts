import { CodeCallPlugin } from '@frontmcp/plugins';
import { App, FrontMcp, LogLevel } from '@frontmcp/sdk';

import ActivitiesListTool from './apps/crm/tools/activities-list.tool';
import ActivitiesLogTool from './apps/crm/tools/activities-log.tool';
import DeploysConfirmTool from './apps/crm/tools/deploys-confirm.tool';

const port = parseInt(process.env['PORT'] ?? '3109', 10);

/** CodeCall with a tool that asks the user for input, which a 2026-07-28 client answers by retrying the request. */
@App({
  name: 'CRM',
  plugins: [CodeCallPlugin.init({ mode: 'codecall_only' })],
  tools: [ActivitiesLogTool, ActivitiesListTool, DeploysConfirmTool],
})
class CrmWithInputApp {}

@FrontMcp({
  info: { name: 'Demo E2E CodeCall (client input)', version: '0.1.0' },
  apps: [CrmWithInputApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  elicitation: { enabled: true },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
})
export default class Server {}
