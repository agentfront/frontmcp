import { Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({ name: 'fetch_url', description: 'Fetches a URL with this.fetch()', inputSchema: { url: z.string() } })
export default class FetchUrlTool extends ToolContext {
  async execute({ url }: { url: string }) {
    const response = await this.fetch(url);
    return { status: response.status, body: await response.text() };
  }
}
