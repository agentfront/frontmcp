import { App, Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'echo',
  description: 'Echo back the input message',
  inputSchema: { message: z.string() },
})
class EchoTool extends ToolContext {
  async execute(input: { message: string }) {
    return { content: [{ type: 'text' as const, text: `Echo: ${input.message}` }] };
  }
}

@App({ id: 'cf-matrix-app', name: 'cf-matrix-app', tools: [EchoTool] })
class CfMatrixApp {}

/** One server for every runtime of the matrix: in process, stdio, Node HTTP and Workers. */
export const serverConfig = {
  info: { name: 'cf-matrix-fixture', version: '1.0.0' },
  apps: [CfMatrixApp],
  http: { entryPath: '/mcp' },
  tasks: { enabled: false },
};
