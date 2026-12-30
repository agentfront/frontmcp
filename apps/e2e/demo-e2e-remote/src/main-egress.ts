import { App, FrontMcp, LogLevel, Tool, ToolContext, z } from '@frontmcp/sdk';

const port = parseInt(process.env['PORT'] ?? '3118', 10);
const allowed = process.env['EGRESS_ALLOW']?.split(',') ?? [];

@Tool({ name: 'read_page', inputSchema: { url: z.string() } })
class ReadPageTool extends ToolContext {
  async execute({ url }: { url: string }) {
    const response = await this.fetch(url);
    return { text: await response.text() };
  }
}

@App({ id: 'pages', name: 'pages', tools: [ReadPageTool] })
class PagesApp {}

@FrontMcp({
  info: { name: 'Egress E2E', version: '0.1.0' },
  apps: [PagesApp],
  fetch: { egress: { allow: allowed } },
  logging: { level: LogLevel.Warn },
  http: { port },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
  auth: { mode: 'public' },
})
export default class EgressServer {}
