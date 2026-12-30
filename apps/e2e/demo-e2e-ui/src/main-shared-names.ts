import { App, FrontMcp, LogLevel, Tool, ToolContext } from '@frontmcp/sdk';

const port = parseInt(process.env['PORT'] ?? '3109', 10);

/** A tool whose widget page says which app it is of. */
function reportOf(app: string, name: string, options: { id?: string; visibility?: 'internal' } = {}) {
  @Tool({
    name,
    inputSchema: {},
    ui: { template: `<p>page of ${app}</p>`, servingMode: 'static' },
    ...options,
  })
  class ReportTool extends ToolContext {
    async execute() {
      return { app };
    }
  }
  return ReportTool;
}

@App({
  id: 'sales',
  name: 'Sales',
  tools: [
    reportOf('sales', 'report'),
    reportOf('sales with an id', 'monthly', { id: 'sales_monthly' }),
    reportOf('sales for tools', 'raw_rows', { visibility: 'internal' }),
  ],
})
class SalesApp {}

@App({ id: 'support', name: 'Support', tools: [reportOf('support', 'report')] })
class SupportApp {}

@FrontMcp({
  info: { name: 'Shared names E2E', version: '0.1.0' },
  apps: [SalesApp, SupportApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public' },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
})
export default class SharedNamesServer {}
