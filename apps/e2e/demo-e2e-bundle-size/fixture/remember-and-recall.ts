import { RememberPlugin } from '@frontmcp/plugin-remember';
import { create, Tool, ToolContext, z } from '@frontmcp/sdk';

class RememberAndRecallTool extends ToolContext {
  async execute({ value }: { value: string }) {
    await this.remember.set('colour', value);
    return (await this.remember.get('colour')) ?? 'nothing';
  }
}
Tool({
  name: 'remember-and-recall',
  description: 'Remember a value and read it back',
  inputSchema: { value: z.string() },
})(RememberAndRecallTool);

/** Start a server with RememberPlugin and no REMEMBER_SECRET, as a page would, and remember a value and recall it. */
export async function rememberAndRecall(value: string): Promise<unknown> {
  const server = await create({
    info: { name: 'browser-remember', version: '1.0.0' },
    tools: [RememberAndRecallTool],
    plugins: [RememberPlugin.init({ type: 'memory' })],
  });
  try {
    return await server.callTool('remember-and-recall', { value });
  } finally {
    await server.dispose();
  }
}
