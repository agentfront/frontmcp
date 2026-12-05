/**
 * E2E: the direct entry points given a `@FrontMcp`-decorated class, and what a `connect()` client of it
 * answers.
 *
 * - `createDirect()`, `createForGraph()` and `createFetchHandler()` take the class, as `connect()` does.
 * - `listJobs()` and `listWorkflows()` list nothing on a server without jobs or workflows; another failed
 *   job call rejects with the tool's error result.
 * - `connectOpenAI()` marks a tool strict only when every argument is required.
 */
import { connect, connectOpenAI, FrontMcpInstance, ToolCallError, type OpenAITool } from '@frontmcp/sdk';

import { notesStore } from '../src/apps/notes/data/notes.store';
import { EntryPointsServer } from '../src/entry-points-server';

describe('Direct entry points with a @FrontMcp class E2E', () => {
  beforeEach(() => {
    notesStore.clear();
  });

  it('createDirect() serves the class', async () => {
    const server = await FrontMcpInstance.createDirect(EntryPointsServer);
    try {
      const created = await server.callTool('create-note', { title: 'Groceries', content: 'milk' });
      const listed = await server.listTools();

      expect(created.isError).toBeFalsy();
      expect(listed.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['create-note', 'search-notes']));
    } finally {
      await server.dispose();
    }
  });

  it('createForGraph() builds the class', async () => {
    const instance = await FrontMcpInstance.createForGraph(EntryPointsServer);
    try {
      expect(instance.getScopes().length).toBeGreaterThan(0);
    } finally {
      await instance.shutdown();
    }
  });

  it('createFetchHandler() answers requests for the class', async () => {
    const handler = await FrontMcpInstance.createFetchHandler(EntryPointsServer);

    const response = await handler(new Request('http://localhost/healthz'));

    expect(response.status).toBe(200);
  });

  describe('a connect() client of a server without jobs or workflows', () => {
    it('lists no jobs and no workflows', async () => {
      const client = await connect(EntryPointsServer);
      try {
        await expect(client.listJobs()).resolves.toEqual({ jobs: [], count: 0 });
        await expect(client.listWorkflows()).resolves.toEqual({ workflows: [], count: 0 });
      } finally {
        await client.close();
      }
    });

    it('rejects another job call with the unknown-tool protocol error (#1704)', async () => {
      const client = await connect(EntryPointsServer);
      try {
        const error = await client.getJobStatus('run-1').catch((e: unknown) => e);

        expect(error).not.toBeInstanceOf(ToolCallError);
        expect(error).toMatchObject({ code: -32602, data: { code: 'TOOL_NOT_FOUND', tool: 'get_job_status' } });
      } finally {
        await client.close();
      }
    });
  });

  it('connectOpenAI() marks a tool strict only when every argument is required', async () => {
    const client = await connectOpenAI(EntryPointsServer);
    try {
      const tools = (await client.listTools()) as OpenAITool[];
      const strictOf = (name: string) => tools.find((tool) => tool.function.name === name)?.function.strict;

      expect(strictOf('create-note')).toBe(true);
      expect(strictOf('search-notes')).toBe(false);
    } finally {
      await client.close();
    }
  });
});
