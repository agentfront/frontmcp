/** Approvals on a server that trusts two issuers, which can each name a user with the same subject; `APPROVAL_E2E_TENANT_CLAIM` sets `auth.tenant`. */
import { ApprovalPlugin } from '@frontmcp/plugin-approval';
import { App, FrontMcp, LogLevel } from '@frontmcp/sdk';

import { opsTools } from './apps/ops/tools';
import AlwaysAllowDeployTool from './apps/ops/tools/always-allow-deploy.tool';

const port = parseInt(process.env['PORT'] ?? '3124', 10);
const issuer = process.env['APPROVAL_E2E_ISSUER'] ?? 'https://auth.approval-e2e.test';
const partnerIssuer = process.env['APPROVAL_E2E_PARTNER_ISSUER'] ?? 'https://partner.approval-e2e.test';
const jwks = JSON.parse(process.env['APPROVAL_E2E_JWKS'] ?? '{"keys":[]}');
const sqlitePath = process.env['APPROVAL_E2E_SQLITE'];
const tenantClaim = process.env['APPROVAL_E2E_TENANT_CLAIM'];
const storage = sqlitePath ? { type: 'sqlite' as const, sqlite: { path: sqlitePath } } : { type: 'memory' as const };

/** The ops tools behind approvals; `APPROVAL_E2E_SQLITE` keeps the approvals in SQLite. */
@App({
  id: 'ops',
  name: 'Ops',
  plugins: [ApprovalPlugin.init({ storage, namespace: 'approval' })],
  tools: [...opsTools, AlwaysAllowDeployTool],
})
class OpsIssuersApp {}

@FrontMcp({
  info: { name: 'Demo E2E Approval (two issuers)', version: '0.1.0' },
  apps: [OpsIssuersApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: {
    mode: 'transparent',
    provider: issuer,
    providerConfig: { jwks, additionalIssuers: [partnerIssuer] },
    requireAudience: false,
    ...(tenantClaim && { tenant: tenantClaim }),
  },
})
export default class Server {}
