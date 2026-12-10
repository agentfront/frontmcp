// One-tool Worker on @frontmcp/edge, bundled by wrangler as it is.
import { createEdgeMcp } from '@frontmcp/edge';
import { app, tool, z } from '@frontmcp/sdk';

const add = tool({ name: 'add', description: 'Add two numbers', inputSchema: { a: z.number(), b: z.number() } })(
  async ({ a, b }) => ({ content: [{ type: 'text', text: String(a + b) }] }),
);

export default createEdgeMcp({
  info: { name: 'footprint', version: '1.0.0' },
  apps: [app({ id: 'calc', name: 'Calculator', tools: [add] })],
  auth: { mode: 'public' },
  http: { entryPath: '/mcp' },
});
