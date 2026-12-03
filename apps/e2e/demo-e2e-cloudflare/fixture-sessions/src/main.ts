import 'reflect-metadata';

import { App, FrontMcp, Resource, ResourceContext, Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'whoami',
  description: 'Return the session id the tool runs in',
  inputSchema: {},
})
class WhoAmITool extends ToolContext {
  async execute() {
    return { content: [{ type: 'text' as const, text: this.authInfo.sessionId ?? 'none' }] };
  }
}

@Tool({
  name: 'announce',
  description: 'Tell connected clients that the resource list changed',
  inputSchema: { note: z.string() },
})
class AnnounceTool extends ToolContext {
  async execute(input: { note: string }) {
    this.notifyResourceListChanged();
    return { content: [{ type: 'text' as const, text: `announced ${input.note}` }] };
  }
}

@Resource({ name: 'status', uri: 'status://worker', mimeType: 'text/plain' })
class StatusResource extends ResourceContext {
  async execute(uri: string) {
    return { contents: [{ uri, mimeType: 'text/plain', text: 'ok' }] };
  }
}

@App({ id: 'cf-sessions-app', name: 'cf-sessions-app', tools: [WhoAmITool, AnnounceTool], resources: [StatusResource] })
class CfSessionsApp {}

@FrontMcp({
  info: { name: 'cf-sessions-fixture', version: '1.0.0' },
  apps: [CfSessionsApp],
  http: { entryPath: '/mcp' },
  tasks: { enabled: false },
})
class CfSessionsServer {}

export default CfSessionsServer;
