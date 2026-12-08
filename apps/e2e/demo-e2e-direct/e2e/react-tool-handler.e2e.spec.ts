/**
 * E2E: the React AI adapter's `createToolCallHandler()` keeps the failure of a tool that fails on a real
 * `create()` server: every LLM format rejects with `ToolCallError`, raw returns the `isError` result.
 */
import { createToolCallHandler } from '@frontmcp/react/ai';
import { create, Tool, ToolCallError, ToolContext, z, type DirectMcpServer } from '@frontmcp/sdk';

@Tool({ name: 'refuse_order', inputSchema: { id: z.string() } })
class RefuseOrderTool extends ToolContext {
  async execute(input: { id: string }) {
    this.fail(`order ${input.id} is closed`);
  }
}

@Tool({ name: 'echo_order', inputSchema: { id: z.string() } })
class EchoOrderTool extends ToolContext {
  async execute(input: { id: string }) {
    return `order ${input.id}`;
  }
}

describe('React AI tool handler on a direct server E2E', () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    server = await create({
      info: { name: 'react-tool-handler', version: '1.0.0' },
      tools: [RefuseOrderTool, EchoOrderTool],
    });
  });

  afterAll(async () => {
    await server.dispose();
  });

  it.each(['openai', 'claude', 'langchain', 'vercel-ai'] as const)(
    'rejects a failed call with ToolCallError on %s',
    async (platform) => {
      const error = await createToolCallHandler(server, platform)
        .callTool('refuse_order', { id: '7' })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ToolCallError);
      expect((error as ToolCallError).message).toBe('order 7 is closed');
      expect((error as ToolCallError).result.isError).toBe(true);
    },
  );

  it('returns the isError result on raw', async () => {
    const result = await createToolCallHandler(server, 'raw').callTool('refuse_order', { id: '7' });

    expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'order 7 is closed' }] });
  });

  it('formats a successful call', async () => {
    const text = await createToolCallHandler(server, 'openai').callTool('echo_order', { id: '7' });

    expect(typeof text).toBe('string');
    expect(text).toContain('order 7');
  });
});
