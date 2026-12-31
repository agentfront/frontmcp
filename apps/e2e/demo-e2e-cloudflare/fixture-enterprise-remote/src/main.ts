import 'reflect-metadata';

import { App, FrontMcp, Tool, ToolContext } from '@frontmcp/sdk';

// The addresses and secrets of the test, passed in with `wrangler dev --var`; the build only reads the server
const idpIssuer = process.env['IDP_ISSUER'] ?? 'http://127.0.0.1:1';
const remoteOrigin = process.env['REMOTE_ORIGIN'] ?? 'http://127.0.0.1:1';
const secret = process.env['CLIENT_SECRET'] ?? 'only-for-the-build';

@Tool({ name: 'whoami', description: 'Return the signed-in subject', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    return { content: [{ type: 'text' as const, text: this.auth.user.sub }] };
  }
}

@App({ id: 'desk', name: 'desk', tools: [WhoAmITool] })
class DeskApp {}

@FrontMcp({
  info: { name: 'cf-enterprise-remote-fixture', version: '1.0.0' },
  apps: [
    DeskApp,
    App.remote(`${remoteOrigin}/mcp`, {
      name: 'mail',
      transportOptions: { fallbackToSSE: false },
      remoteAuth: {
        mode: 'enterprise',
        idp: { issuer: idpIssuer, clientId: 'gateway', clientSecret: secret },
        issuer: remoteOrigin,
        clientId: 'gateway-at-remote',
        clientSecret: secret,
      },
    }),
  ],
  http: { entryPath: '/mcp' },
  tasks: { enabled: false },
  auth: {
    mode: 'remote',
    provider: idpIssuer,
    clientId: 'gateway',
    clientSecret: secret,
    scopes: ['openid', 'offline_access'],
    providerConfig: { id: 'idp' },
  },
})
class CfEnterpriseRemoteServer {}

export default CfEnterpriseRemoteServer;
