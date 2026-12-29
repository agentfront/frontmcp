import 'reflect-metadata';

import {
  App,
  FrontMcp,
  Provider,
  ProviderScope,
  Resource,
  ResourceContext,
  ResourceTemplate,
  Skill,
  SkillContext,
  Tool,
  ToolContext,
} from '@frontmcp/sdk';

/** The identity provider the e2e spec serves its signing keys from. */
const PROVIDER = 'http://127.0.0.1:8799';

@Resource({ name: 'orders', uri: 'orders://open', mimeType: 'text/plain' })
class OpenOrdersResource extends ResourceContext {
  async execute(uri: string) {
    return { contents: [{ uri, mimeType: 'text/plain', text: 'none' }] };
  }
}

@ResourceTemplate({ name: 'order', uriTemplate: 'orders://by-id/{id}', mimeType: 'text/plain' })
class OrderResource extends ResourceContext<{ id: string }> {
  async execute(uri: string) {
    return { contents: [{ uri, mimeType: 'text/plain', text: 'open' }] };
  }
}

@Tool({ name: 'add_order', description: 'Add an order, which changes the open orders', inputSchema: {} })
class AddOrderTool extends ToolContext {
  async execute() {
    this.notifyResourceUpdated('orders://open');
    return { added: true };
  }
}

@Tool({ name: 'cancel_orders', description: 'Cancel all orders', inputSchema: {} })
class CancelOrdersTool extends ToolContext {
  async execute() {
    return { cancelled: true };
  }
}

/** One per session. The request it starts in the session's first call is still read in the next one. */
@Provider({ name: 'session-notes', scope: ProviderScope.CONTEXT })
class SessionNotesProvider {
  readonly id = crypto.randomUUID();
  readonly signingKeys = fetch(`${PROVIDER}/jwks`);
}

@Tool({ name: 'read_notes', description: 'The notes object that the session has', inputSchema: {} })
class ReadNotesTool extends ToolContext {
  async execute() {
    const { id, signingKeys } = this.get(SessionNotesProvider);
    const { keys } = (await (await signingKeys).clone().json()) as { keys: unknown[] };
    return { id, keys: keys.length, session: this.context.verifiedSessionId };
  }
}

@Skill({
  name: 'take-orders',
  description: 'Take orders at the counter',
  instructions: 'Add each order.',
  tools: ['add_order'],
})
class TakeOrdersSkill extends SkillContext {}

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
  tools: [AddOrderTool, CancelOrdersTool, DescribeSessionTool, ReadNotesTool],
  resources: [OpenOrdersResource, OrderResource],
  skills: [TakeOrdersSkill],
  providers: [SessionNotesProvider],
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
