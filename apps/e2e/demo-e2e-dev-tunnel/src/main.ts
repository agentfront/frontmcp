import { App, FrontMcp, LogLevel, Tool, ToolContext } from '@frontmcp/sdk';

@Tool({ name: 'public_url', description: 'The public URL this request reached the server at', inputSchema: {} })
class PublicUrlTool extends ToolContext {
  async execute() {
    return { serverUrl: this.context.metadata.serverUrl ?? null };
  }
}

@App({ name: 'tunnel', tools: [PublicUrlTool] })
class TunnelApp {}

@FrontMcp({
  info: { name: 'Demo E2E Dev Tunnel', version: '0.1.0' },
  apps: [TunnelApp],
  logging: { level: LogLevel.Warn },
  http: { port: parseInt(process.env['PORT'] ?? '3120', 10) },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
})
export default class Server {}
