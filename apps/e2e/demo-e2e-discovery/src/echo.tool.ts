import { Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'echo',
  description: 'Listed in the app, so it wins over src/tools/echo.tool.ts',
  inputSchema: { text: z.string() },
})
export default class ListedEchoTool extends ToolContext {
  async execute({ text }: { text: string }) {
    return { echoed: text, by: 'listed' };
  }
}
