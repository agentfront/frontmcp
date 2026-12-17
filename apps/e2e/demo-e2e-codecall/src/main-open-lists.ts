import { CodeCallPlugin } from '@frontmcp/plugins';
import { App, FrontMcp, LogLevel } from '@frontmcp/sdk';

import UsersListTool from './apps/crm/tools/users-list.tool';

const port = parseInt(process.env['PORT'] ?? '3112', 10);

/** CodeCall with the `balanced` preset and empty `vm.disabledBuiltins` and `vm.disabledGlobals` lists. */
@App({
  name: 'CRM',
  plugins: [
    CodeCallPlugin.init({
      mode: 'codecall_only',
      vm: { preset: 'balanced', disabledBuiltins: [], disabledGlobals: [] },
    }),
  ],
  tools: [UsersListTool],
})
class CrmWithOpenListsApp {}

@FrontMcp({
  info: { name: 'Demo E2E CodeCall (open lists)', version: '0.1.0' },
  apps: [CrmWithOpenListsApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
})
export default class Server {}
