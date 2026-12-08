import { CodeCallPlugin } from '@frontmcp/plugins';
import { App, FrontMcp, LogLevel } from '@frontmcp/sdk';

import ActivitiesCountTool from './apps/crm/tools/activities-count.tool';
import ActivitiesListTool from './apps/crm/tools/activities-list.tool';
import ActivitiesLogTool from './apps/crm/tools/activities-log.tool';
import DeploysCheckedTool from './apps/crm/tools/deploys-checked.tool';
import DeploysConfirmTool from './apps/crm/tools/deploys-confirm.tool';
import DeploysLoggedTool from './apps/crm/tools/deploys-logged.tool';
import GithubConnectTool from './apps/crm/tools/github-connect.tool';
import GithubDeployTool from './apps/crm/tools/github-deploy.tool';

const port = parseInt(process.env['PORT'] ?? '3110', 10);
const issuer = process.env['CODECALL_E2E_ISSUER'] ?? 'https://auth.codecall-e2e.test';
const jwks = JSON.parse(process.env['CODECALL_E2E_JWKS'] ?? '{"keys":[]}');
const sqlitePath = process.env['CODECALL_E2E_RUNS_SQLITE'];

/**
 * CodeCall whose runs a client signal stops (a request for input, a credential) wait for the client's retry. Callers
 * sign in with a token of `CODECALL_E2E_ISSUER`, so a run has an owner on 2026-07-28 too; with
 * `CODECALL_E2E_RUNS_SQLITE`, every instance started with the same file and secrets shares its runs.
 */
@App({
  name: 'CRM',
  plugins: [
    CodeCallPlugin.init({
      mode: 'codecall_only',
      directCalls: { enabled: true },
      runs: { storage: sqlitePath ? { type: 'sqlite', sqlite: { path: sqlitePath } } : { type: 'memory' } },
    }),
  ],
  tools: [
    ActivitiesLogTool,
    ActivitiesListTool,
    ActivitiesCountTool,
    DeploysConfirmTool,
    GithubDeployTool,
    GithubConnectTool,
    DeploysCheckedTool,
    DeploysLoggedTool,
  ],
})
class CrmWithContinuedRunsApp {}

@FrontMcp({
  info: { name: 'Demo E2E CodeCall (continued runs)', version: '0.1.0' },
  apps: [CrmWithContinuedRunsApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  elicitation: { enabled: true },
  auth: { mode: 'transparent', provider: issuer, providerConfig: { jwks }, requireAudience: false },
})
export default class Server {}
