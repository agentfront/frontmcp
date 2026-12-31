import { CodeCallPlugin } from '@frontmcp/plugins';
import { App, FrontMcp, LogLevel } from '@frontmcp/sdk';

import UsersListTool from './apps/crm/tools/users-list.tool';

const port = parseInt(process.env['PORT'] ?? '3111', 10);

/** CodeCall on a public server, with a budget of one tool call for each caller. */
@App({
  name: 'CRM',
  plugins: [
    CodeCallPlugin.init({
      mode: 'codecall_only',
      vm: { timeoutMs: 20000 },
      budgets: {
        limits: [{ name: 'calls', counts: 'toolCalls', limit: 1, windowSeconds: 3600, onExceeded: 'denied' }],
      },
    }),
  ],
  tools: [UsersListTool],
})
class CrmWithBudgetApp {}

@FrontMcp({
  info: { name: 'Demo E2E CodeCall (budgets)', version: '0.1.0' },
  apps: [CrmWithBudgetApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public' },
})
export default class Server {}
