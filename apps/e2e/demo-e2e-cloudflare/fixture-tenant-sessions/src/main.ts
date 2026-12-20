import 'reflect-metadata';

import { App, FrontMcp, Tool, ToolContext } from '@frontmcp/sdk';

/** The identity provider the e2e spec serves its signing keys from. */
const PROVIDER = 'http://127.0.0.1:8797';

@Tool({ name: 'whoami', description: 'Return the tenant of the caller', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    return { content: [{ type: 'text' as const, text: String(this.authInfo.extra?.['tenant'] ?? 'none') }] };
  }
}

@App({ id: 'cf-tenant-app', name: 'cf-tenant-app', tools: [WhoAmITool] })
class CfTenantApp {}

@FrontMcp({
  info: { name: 'cf-tenant-sessions-fixture', version: '1.0.0' },
  apps: [CfTenantApp],
  http: { entryPath: '/mcp' },
  tasks: { enabled: false },
  auth: {
    mode: 'transparent',
    provider: PROVIDER,
    providerConfig: { jwksUri: `${PROVIDER}/jwks` },
    requireAudience: false,
    tenant: 'org_id',
  },
})
class CfTenantSessionsServer {}

export default CfTenantSessionsServer;
