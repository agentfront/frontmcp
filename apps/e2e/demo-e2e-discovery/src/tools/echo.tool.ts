import { Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'echo',
  description: 'The discovered echo, which the listed one replaces',
  inputSchema: { text: z.string() },
})
export default class DiscoveredEchoTool extends ToolContext {
  async execute({ text }: { text: string }) {
    return { echoed: text, by: 'discovered' };
  }
}
