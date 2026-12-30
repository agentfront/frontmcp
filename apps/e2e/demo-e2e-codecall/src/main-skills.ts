import { CodeCallPlugin } from '@frontmcp/plugins';
import { App, FrontMcp, LogLevel, skill } from '@frontmcp/sdk';

import UsersListTool from './apps/crm/tools/users-list.tool';

const port = parseInt(process.env['PORT'] ?? '3113', 10);

/** CodeCall on a server with skills: one that names a tool, and one that is only text. */
@App({
  name: 'CRM',
  plugins: [CodeCallPlugin.init({ mode: 'codecall_only' })],
  tools: [UsersListTool],
  skills: [
    skill({
      name: 'user-audit',
      description: 'Audit the users of the account',
      instructions: 'List the users, then look for ones who left.',
      tools: ['users-list'],
    }),
    skill({
      name: 'leaver-policy',
      description: 'What happens to the account of a person who left',
      instructions: 'Close it within a day.',
    }),
  ],
})
class CrmWithSkillsApp {}

@FrontMcp({
  info: { name: 'Demo E2E CodeCall (skills)', version: '0.1.0' },
  apps: [CrmWithSkillsApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  skillsConfig: { tool: true },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
})
export default class Server {}
