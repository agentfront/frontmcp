/**
 * A remote without FrontMCP: the official MCP server package, which is imported here on purpose, as an independent peer.
 * `export` and `confirm` run as tasks, `card` has a page, and the first answer of `pay` and `look` is lost. `/runs` counts how often each one ran, and how many tasks were cancelled.
 */
import { createServer, type ServerResponse } from 'node:http';

import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer, type ServerContext } from '@modelcontextprotocol/server';
import { InMemoryTaskStore, TasksExtension } from '@modelcontextprotocol/server/ext/tasks';
import { z } from 'zod/v4';

const port = parseInt(process.env['PORT'] ?? '3123', 10);
const store = new InMemoryTaskStore();
const runs: Record<string, number> = {};
const openAnswers = new Set<ServerResponse>();
let awayUntil = 0;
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

  // With `awayMs` the whole server answers 503 for that long after it made the task
  const exportInput = z.object({ ms: z.number(), awayMs: z.number().default(0) });
  server.registerTool('export', { inputSchema: exportInput }, async ({ ms, awayMs }, ctx) => {
    const { handle, work } = await start('export', ctx);
    awayUntil = Date.now() + awayMs;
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
  // The connection drops after the first run
  const answerLate = (name: string) => () => {
    runs[name] = (runs[name] ?? 0) + 1;
    if (runs[name] === 1) for (const response of openAnswers) response.destroy();
    return text(`${name}: ${runs[name]}`);
  };
  server.registerTool('pay', { inputSchema: z.object({}) }, answerLate('pay'));
  server.registerTool('look', { inputSchema: z.object({}), annotations: { readOnlyHint: true } }, answerLate('look'));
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
  if (Date.now() < awayUntil) {
    response.statusCode = 503;
    return void response.end('later');
  }
  openAnswers.add(response);
  response.once('close', () => openAnswers.delete(response));
  void answer(request, response);
}).listen(port, '127.0.0.1');
