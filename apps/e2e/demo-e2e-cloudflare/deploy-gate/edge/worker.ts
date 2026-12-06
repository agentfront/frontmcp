// The @frontmcp/edge fixture the Cloudflare deploy gate deploys: sessions kept in a Durable Object.
import { createEdgeMcp } from '@frontmcp/edge';
import { app, tool, z } from '@frontmcp/sdk';

const echo = tool({
  name: 'echo',
  description: 'Echo back the input message',
  inputSchema: { message: z.string() },
})(async ({ message }) => `Echo: ${message}`);

const mcp = createEdgeMcp({
  info: { name: 'cf-deploy-gate-edge', version: '1.0.0' },
  apps: [app({ id: 'deploy-gate', name: 'Deploy gate', tools: [echo] })],
  http: { entryPath: '/mcp' },
  auth: { mode: 'public' },
  tasks: { enabled: false },
  sessions: {},
});

export default mcp;
export const FrontMcpSession = mcp.SessionDurableObject;
