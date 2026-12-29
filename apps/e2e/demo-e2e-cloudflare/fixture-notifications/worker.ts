// Background tasks that run in Durable Objects of their own, and tell the clients of sessions held in other ones.
import 'reflect-metadata';

import { createEdgeMcp } from '@frontmcp/edge';
import { App, Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'export',
  description: 'Tells its progress, waits, then answers',
  inputSchema: { ms: z.number() },
  outputSchema: { user: z.string() },
  execution: { taskSupport: 'required' },
})
class ExportTool extends ToolContext {
  async execute({ ms }: { ms: number }) {
    await this.progress(1, 2, 'half');
    await this.notify('the first half is written');
    await new Promise((resolve) => setTimeout(resolve, ms));
    return { user: String(this.context.authInfo.user?.sub) };
  }
}

@App({ id: 'cf-notifications-app', name: 'cf-notifications-app', tools: [ExportTool] })
class CfNotificationsApp {}

const mcp = createEdgeMcp({
  info: { name: 'cf-notifications-fixture', version: '1.0.0' },
  apps: [CfNotificationsApp],
  http: { entryPath: '/mcp' },
  auth: { mode: 'static', tokens: ['desk-key', 'other-desk-key'] },
  tasks: { enabled: true, storage: { type: 'cloudflare-durable-object' } },
  sessions: {},
  runs: {},
  notifications: {},
});

export default mcp;
export const FrontMcpStore = mcp.StorageDurableObject;
export const FrontMcpRun = mcp.RunDurableObject;
export const FrontMcpSession = mcp.SessionDurableObject;
