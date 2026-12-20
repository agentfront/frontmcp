import 'reflect-metadata';

import { App, FrontMcp, Tool, ToolContext, z } from '@frontmcp/sdk';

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

@App({ id: 'cf-worker-app', name: 'cf-worker-app', tools: [EchoTool] })
class CfWorkerApp {}

@FrontMcp({
  info: { name: 'cf-worker-fixture', version: '1.0.0' },
  apps: [CfWorkerApp],
  auth: { mode: 'public' },
  // Config-driven worker endpoint: serve MCP at /mcp (default is the worker
  // root `/`). The same `http` block drives the Express host and the worker.
  // A web-standard route (#1583) runs on the worker as it does on the Node host.
  http: {
    entryPath: '/mcp',
    routes: [
      {
        method: 'POST',
        path: '/web/echo/:name',
        fetch: async (request, { params }) => Response.json({ name: params['name'], body: await request.text() }),
      },
    ],
  },
  // Background tasks need distributed storage (Redis/Upstash) on edge runtimes;
  // this fixture has none, so disable them. (A real worker would configure
  // tasks.redis or leave them off.)
  tasks: { enabled: false },
  // The SDK loads @frontmcp/observability lazily; the worker entry must bundle it (#768).
  metrics: { enabled: true, auth: 'public' },
})
class CfWorkerServer {}

export default CfWorkerServer;
