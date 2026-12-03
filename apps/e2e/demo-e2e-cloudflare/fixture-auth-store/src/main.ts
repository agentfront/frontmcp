import 'reflect-metadata';

import { App, FrontMcp, Tool, ToolContext } from '@frontmcp/sdk';

@Tool({ name: 'whoami', description: 'Return the signed-in subject', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    return { content: [{ type: 'text' as const, text: String(this.authInfo.extra?.['sub'] ?? 'unknown') }] };
  }
}

@App({ id: 'cf-auth-app', name: 'cf-auth-app', tools: [WhoAmITool] })
class CfAuthApp {}

@FrontMcp({
  info: { name: 'cf-auth-store-fixture', version: '1.0.0' },
  apps: [CfAuthApp],
  http: { entryPath: '/mcp' },
  tasks: { enabled: false },
  auth: {
    mode: 'local',
    requireRegisteredClients: false,
    allowDefaultPublic: false,
    requireEmail: false,
    anonymousSubject: 'worker-operator',
  },
})
class CfAuthStoreServer {}

export default CfAuthStoreServer;
