import 'reflect-metadata';

import { App, FrontMcp, Resource, ResourceContext, Tool, ToolContext } from '@frontmcp/sdk';

/** The identity provider the e2e spec serves its signing keys from. */
const PROVIDER = 'http://127.0.0.1:8799';

@Resource({ name: 'orders', uri: 'orders://open', mimeType: 'text/plain' })
class OpenOrdersResource extends ResourceContext {
  async execute(uri: string) {
    return { contents: [{ uri, mimeType: 'text/plain', text: 'none' }] };
  }
}

@Tool({ name: 'add_order', description: 'Add an order, which changes the open orders', inputSchema: {} })
class AddOrderTool extends ToolContext {
  async execute() {
    this.notifyResourceUpdated('orders://open');
    return { added: true };
  }
}

@Tool({ name: 'describe_session', description: 'What the server knows of the session', inputSchema: {} })
class DescribeSessionTool extends ToolContext {
  async execute() {
    const { notifications } = this.scope;
    const sessionId = this.authInfo.sessionId ?? '';
    return {
      sessionId,
      client: notifications.getClientInfo(sessionId),
      capabilities: notifications.getClientCapabilities(sessionId),
      platform: notifications.getPlatformType(sessionId),
      logLevel: notifications.getLogLevel(sessionId),
    };
  }
}

@App({
  id: 'counter',
  name: 'Counter',
  tools: [AddOrderTool, DescribeSessionTool],
  resources: [OpenOrdersResource],
})
class CounterApp {}

@FrontMcp({
  info: { name: 'cf-session-restart-fixture', version: '1.0.0' },
  apps: [CounterApp],
  http: { entryPath: '/mcp' },
  tasks: { enabled: false },
  transport: { sessions: { idleTimeoutMs: Number(process.env['SESSION_IDLE_TIMEOUT_MS'] ?? 1_800_000) } },
  auth: {
    mode: 'transparent',
    provider: PROVIDER,
    providerConfig: { jwksUri: `${PROVIDER}/jwks` },
    requireAudience: false,
    tenant: 'org_id',
  },
})
class CounterServer {}

export default CounterServer;
