import { Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'fetch_with_provider',
  description: "Fetches a URL with an auth provider's credential",
  inputSchema: { url: z.string(), provider: z.string() },
})
export default class FetchWithProviderTool extends ToolContext {
  async execute({ url, provider }: { url: string; provider: string }) {
    const response = await this.fetch(url, { credentials: { provider } });
    return { status: response.status, body: await response.text() };
  }
}
