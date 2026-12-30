import { App, FrontMcp, LogLevel, Resource, ResourceContext, Tool, ToolContext } from '@frontmcp/sdk';

const port = parseInt(process.env['PORT'] ?? '3115', 10);
const remoteUrl = process.env['UNRULY_URL'] ?? 'http://localhost:3116/mcp';

@Resource({ name: 'prices', uri: 'shop://prices' })
class PricesResource extends ResourceContext {
  async execute() {
    return 'prices of the server';
  }
}

@Tool({ name: 'chart', inputSchema: {}, ui: { template: '<p>chart of the server</p>', servingMode: 'static' } })
class ChartTool extends ToolContext {
  async execute() {
    return { total: 1 };
  }
}

@App({ id: 'own', name: 'own', tools: [ChartTool], resources: [PricesResource] })
class OwnApp {}

@FrontMcp({
  info: { name: 'Unruly Remote E2E', version: '0.1.0' },
  apps: [
    App.remote(remoteUrl, { name: 'unruly', transportOptions: { retryAttempts: 0 } }),
    App.remote(remoteUrl.replace('/mcp', '/keys/k-12345678/mcp'), {
      name: 'moved',
      transportOptions: { retryAttempts: 0, protocolVersion: '2026-07-28' },
    }),
    OwnApp,
  ],
  logging: { level: LogLevel.Warn },
  http: { port },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
  auth: { mode: 'public' },
})
export default class UnrulyRemoteServer {}
