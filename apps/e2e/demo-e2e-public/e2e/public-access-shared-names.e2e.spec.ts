/**
 * E2E: `publicAccess` on a server whose two apps (notes, archive) both have a `list-notes` tool and a
 * `summarize-notes` prompt.
 *
 * A bare name both apps have lists neither app's entry for an anonymous caller, and one startup warning per such name
 * names the full names to list instead. A full name (`Notes:list-notes`) lists that app's entry only. A name one app
 * has keeps working by its bare name.
 */
import { expect, test } from '@frontmcp/testing';

const JWT_SECRET = 'public-e2e-shared-secret-0123456789abc';
const SERVER = { server: 'apps/e2e/demo-e2e-public/src/main.ts', project: 'demo-e2e-public' } as const;
const NOT_PUBLIC = 'not available to anonymous callers';

test.describe('publicAccess listing bare names both apps have', () => {
  test.use({
    ...SERVER,
    env: {
      JWT_SECRET,
      PUBLIC_WITH_ARCHIVE: '1',
      PUBLIC_ACCESS_TOOLS: 'list-notes,whoami',
      PUBLIC_ACCESS_PROMPTS: 'summarize-notes',
    },
  });

  test("lists and runs neither app's entry of those names, and still a name one app has", async ({ server }) => {
    const client = await server.createClient();
    try {
      const tools = await client.tools.list();
      const prompts = await client.prompts.list();
      const notesCall = await client.tools.call('Notes:list-notes', {});
      const archiveCall = await client.tools.call('archive:list-notes', {});
      const archiveGet = await client.prompts.get('archive:summarize-notes');
      const whoami = await client.tools.call('whoami', {});

      expect(tools.map((tool) => tool.name)).toEqual(['whoami']);
      expect(prompts).toEqual([]);
      expect(notesCall).toBeError();
      expect(JSON.stringify(notesCall.raw)).toContain(NOT_PUBLIC);
      expect(archiveCall).toBeError();
      expect(JSON.stringify(archiveCall.raw)).toContain(NOT_PUBLIC);
      expect(archiveGet.isError).toBe(true);
      expect(JSON.stringify(archiveGet.error)).toContain(NOT_PUBLIC);
      expect(whoami).toBeSuccessful();
    } finally {
      await client.disconnect();
    }
  });

  test('warns once per shared name at startup, naming the full names', async ({ server }) => {
    const notices = server.getLogs().filter((line) => line.includes('publicAccess.'));

    expect(notices.filter((line) => line.includes('publicAccess.tools lists "list-notes"'))).toHaveLength(1);
    expect(notices.filter((line) => line.includes('publicAccess.prompts lists "summarize-notes"'))).toHaveLength(1);
    expect(notices.join('\n')).toContain('"Notes:list-notes", "archive:list-notes"');
    expect(notices.some((line) => line.includes('"whoami"'))).toBe(false);
  });
});

test.describe('publicAccess listing full names', () => {
  test.use({
    ...SERVER,
    env: {
      JWT_SECRET,
      PUBLIC_WITH_ARCHIVE: '1',
      PUBLIC_ACCESS_TOOLS: 'Notes:list-notes',
      PUBLIC_ACCESS_PROMPTS: 'Notes:summarize-notes',
    },
  });

  test('completes the full names prompts/get answers, and refuses the others alike', async ({ mcp }) => {
    const complete = (name: string) =>
      mcp.raw.request({
        jsonrpc: '2.0',
        id: 1,
        method: 'completion/complete',
        params: { ref: { type: 'ref/prompt', name }, argument: { name: 'format', value: 'b' } },
      });

    expect((await complete('Notes:summarize-notes')).result).toEqual({ completion: { values: ['brief'] } });
    expect((await complete('archive:summarize-notes')).error?.message).toContain(NOT_PUBLIC);
  });

  test("lists and runs that app's entry only", async ({ server }) => {
    const client = await server.createClient();
    try {
      const tools = await client.tools.list();
      const prompts = await client.prompts.list();
      const notesCall = await client.tools.call('Notes:list-notes', {});
      const archiveCall = await client.tools.call('archive:list-notes', {});
      const notesGet = await client.prompts.get('Notes:summarize-notes');
      const archiveGet = await client.prompts.get('archive:summarize-notes');

      expect(tools.map((tool) => tool.name)).toEqual(['Notes:list-notes']);
      expect(prompts.map((prompt) => prompt.name)).toEqual(['Notes:summarize-notes']);
      expect(notesCall).toBeSuccessful();
      expect(archiveCall).toBeError();
      expect(JSON.stringify(archiveCall.raw)).toContain(NOT_PUBLIC);
      expect(notesGet.isSuccess).toBe(true);
      expect(archiveGet.isError).toBe(true);
      expect(server.getLogs().filter((line) => line.includes('which more than one app'))).toEqual([]);
    } finally {
      await client.disconnect();
    }
  });
});
