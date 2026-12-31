/**
 * E2E: the 2026-07-28 client of FrontMCP reads the tasks of the official server (SEP-2663). The server runs in this
 * process, behind its own fetch handler.
 */
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { InMemoryTaskStore, TasksExtension } from '@modelcontextprotocol/server/ext/tasks';
import { z } from 'zod/v4';

import { McpStatelessClient, TASKS_CLIENT_CAPABILITY } from '@frontmcp/sdk';

const AGREE = {
  method: 'elicitation/create' as const,
  params: {
    mode: 'form' as const,
    message: 'Publish the report?',
    requestedSchema: { type: 'object' as const, properties: { ok: { type: 'boolean' as const } } },
  },
};

describe('The tasks of the official server', () => {
  const store = new InMemoryTaskStore();
  const runs: string[] = [];

  const handler = createMcpHandler(() => {
    const tasks = new TasksExtension(store, { defaultPollIntervalMs: 100 });
    const server = new McpServer({ name: 'official-server', version: '1.0.0' }, { extensions: [tasks] });
    server.registerTool('report', { inputSchema: z.object({}) }, async (_args, context) => {
      runs.push('report');
      const task = await tasks.create(context);
      setTimeout(() => {
        void store.handle(task.taskId).complete({ content: [{ type: 'text', text: 'the report' }] });
      }, 300);
      return task;
    });
    server.registerTool('publish', { inputSchema: z.object({}) }, async (_args, context) => {
      runs.push('publish');
      const task = await tasks.create(context);
      const work = store.handle(task.taskId);
      void work.requireInput({ agree: AGREE }).then((answers) => {
        return work.complete({ content: [{ type: 'text', text: JSON.stringify(answers) }] });
      });
      return task;
    });
    return server;
  });

  const client = new McpStatelessClient({
    url: 'http://official.test/mcp',
    fetchImpl: ((input: string | URL, init?: RequestInit) => handler.fetch(new Request(input, init))) as typeof fetch,
    capabilities: { ...TASKS_CLIENT_CAPABILITY, elicitation: { form: {} } },
    handlers: { onElicit: () => ({ action: 'accept', content: { ok: true } }) },
  });

  it('are read to their end, and the tool runs once', async () => {
    const result = await client.callTool('report');
    expect(result).toMatchObject({ content: [{ type: 'text', text: 'the report' }] });
    expect(runs).toEqual(['report']);
  });

  it('get the answer to what they ask', async () => {
    const result = await client.callTool('publish');
    const [{ text }] = result['content'] as Array<{ text: string }>;
    expect(JSON.parse(text)).toEqual({ agree: { action: 'accept', content: { ok: true } } });
  });
});
