/**
 * A remote without FrontMCP: the official MCP server package, which is imported here on purpose, as an independent peer.
 * Its tools run as tasks only, except `card`, which has a page. `/runs` counts how often each one ran, and how many tasks were cancelled.
 */
import { createServer } from 'node:http';

import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer, type ServerContext } from '@modelcontextprotocol/server';
import { InMemoryTaskStore, TasksExtension } from '@modelcontextprotocol/server/ext/tasks';
import { z } from 'zod/v4';

const port = parseInt(process.env['PORT'] ?? '3123', 10);
const store = new InMemoryTaskStore();
const runs: Record<string, number> = {};
const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });
const question = (message: string) => ({
  method: 'elicitation/create' as const,
  params: {
    mode: 'form' as const,
    message,
    requestedSchema: { type: 'object' as const, properties: { ok: { type: 'boolean' as const } } },
  },
});

const handler = createMcpHandler(() => {
  const tasks = new TasksExtension(store, { defaultPollIntervalMs: 100 });
  const server = new McpServer({ name: 'official', version: '1.0.0' }, { extensions: [tasks] });
  const start = async (name: string, ctx: ServerContext) => {
    runs[name] = (runs[name] ?? 0) + 1;
    const handle = await tasks.create(ctx);
    const work = store.handle(handle.taskId);
    const cancelled = () => (runs['cancelled'] = (runs['cancelled'] ?? 0) + 1);
    work.signal.addEventListener('abort', cancelled, { once: true });
    return { handle, work };
  };

  server.registerTool('export', { inputSchema: z.object({ ms: z.number() }) }, async ({ ms }, ctx) => {
    const { handle, work } = await start('export', ctx);
    setTimeout(() => void work.complete(text('exported')).catch(() => undefined), ms);
    return handle;
  });
  server.registerTool('confirm', { inputSchema: z.object({}) }, async (_args, ctx) => {
    const { handle, work } = await start('confirm', ctx);
    void work
      .requireInput({ first: question('Export?') })
      .then(async (first) => ({ ...first, ...(await work.requireInput({ second: question('Really?') })) }))
      .then((answers) => work.complete(text(JSON.stringify(answers))))
      .catch(() => undefined);
    return handle;
  });
  // The page of a tool, and what the client of the call declares
  const page = 'ui://official/card.html';
  const _meta = { ui: { resourceUri: page } };
  server.registerTool('card', { inputSchema: z.object({}), _meta }, () => {
    return text(JSON.stringify(server.server.getClientCapabilities() ?? {}));
  });
  server.registerResource('card page', page, { mimeType: 'text/html;profile=mcp-app' }, () => ({
    contents: [{ uri: page, mimeType: 'text/html;profile=mcp-app', text: '<p>Card</p>' }],
  }));
  return server;
});

const answer = toNodeHandler(handler);
createServer((request, response) => {
  if (request.url === '/runs') return void response.end(JSON.stringify(runs));
  if (request.method === 'GET') return void response.end('ok');
  void answer(request, response);
}).listen(port, '127.0.0.1');
