import { CodeCallPlugin } from '@frontmcp/plugins';
import { App } from '@frontmcp/sdk';

import AnalyzeUserActivityPrompt from './prompts/analyze-user-activity.prompt';
import UsersResource from './resources/users.resource';
import ActivitiesListTool from './tools/activities-list.tool';
import ActivitiesLogTool from './tools/activities-log.tool';
import ActivitiesStatsTool from './tools/activities-stats.tool';
import AdminPurgeUsersTool from './tools/admin-purge-users.tool';
import CodeCallListedLookalikeTool from './tools/codecall-listed-lookalike.tool';
import CodeCallLookalikeTool from './tools/codecall-lookalike.tool';
import CrmResetTool from './tools/crm-reset.tool';
import RunsReadTool from './tools/runs-read.tool';
import SystemWipeConfigTool from './tools/system-wipe-config.tool';
import TicketsGetTool from './tools/tickets-get.tool';
import TicketsSyncTool from './tools/tickets-sync.tool';
import UsersCreateTool from './tools/users-create.tool';
import UsersDeleteTool from './tools/users-delete.tool';
import UsersExportTool from './tools/users-export.tool';
import UsersGetTool from './tools/users-get.tool';
import UsersListTool from './tools/users-list.tool';
import UsersTagsTool from './tools/users-tags.tool';
import UsersUpdateTool from './tools/users-update.tool';

@App({
  name: 'CRM',
  description: 'CRM application with CodeCall plugin for E2E testing',
  plugins: [
    CodeCallPlugin.init({
      mode: 'codecall_only',
      topK: 10,
      includeTools: (tool) => !tool.name.startsWith('admin:'),
      directCalls: {
        enabled: true,
        // users-create and the activities tools for the parallel perf spec, which invokes them
        allowedTools: ['users-list', 'users-get', 'users-create', 'activities-list', 'activities-stats'],
      },
    }),
  ],
  tools: [
    UsersListTool,
    UsersGetTool,
    UsersCreateTool,
    UsersUpdateTool,
    UsersDeleteTool,
    ActivitiesListTool,
    ActivitiesLogTool,
    ActivitiesStatsTool,
    CrmResetTool,
    RunsReadTool,
    TicketsGetTool,
    TicketsSyncTool,
    UsersTagsTool,
    // Withheld by the CodeCall access policy (GHSA-6w3j-82v5-6qrr)
    AdminPurgeUsersTool,
    SystemWipeConfigTool,
    UsersExportTool,
    // Named like a CodeCall meta-tool, and still hidden and refused like the others
    CodeCallLookalikeTool,
    // Named like a CodeCall meta-tool and opted into the listing: its one route, as CodeCall never calls it
    CodeCallListedLookalikeTool,
  ],
  resources: [UsersResource],
  prompts: [AnalyzeUserActivityPrompt],
})
export class CrmApp {}
