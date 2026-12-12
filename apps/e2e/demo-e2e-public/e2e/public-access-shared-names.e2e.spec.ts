/**
 * E2E: `publicAccess` on a server whose two apps (notes, archive) both have a `list-notes` tool, a
 * `summarize-notes` prompt and an `All Notes` resource (at `notes://all` and `archive://all`).
 *
 * A bare name both apps have lists neither app's entry for an anonymous caller, and one startup warning per such name
 * names the full names to list instead. A full name (`Notes.list-notes`) or a resource's URI lists that app's entry
 * only. A name one app has keeps working by its bare name. `completion/complete` resolves a full name as `prompts/get`
 * does, so it completes the listed app's prompt and refuses the other's with the same error.
 */
import { expect, test } from '@frontmcp/testing';

const JWT_SECRET = 'public-e2e-shared-secret-0123456789abc';
const SERVER = { server: 'apps/e2e/demo-e2e-public/src/main.ts', project: 'demo-e2e-public' } as const;
const NOT_PUBLIC = 'not available to anonymous callers';

/** A `completion/complete` of the `format` argument of the prompt `name` names. */
const completeFormat = (name: string) => ({
  jsonrpc: '2.0' as const,
  id: `complete-${name}`,
  method: 'completion/complete',
  params: { ref: { type: 'ref/prompt', name }, argument: { name: 'format', value: 'b' } },
});

/** What a client acts on in an error: its JSON-RPC code, its message and its FrontMCP code. */
const contractOf = (error: { code?: number; message?: string; data?: unknown } | undefined) => ({
  code: error?.code,
  message: error?.message,
  frontmcpCode: (error?.data as { code?: string } | undefined)?.code,
});

test.describe('publicAccess listing bare names both apps have', () => {
  test.use({
    ...SERVER,
    env: {
      JWT_SECRET,
      PUBLIC_WITH_ARCHIVE: '1',
      PUBLIC_ACCESS_TOOLS: 'list-notes,whoami',
      PUBLIC_ACCESS_PROMPTS: 'summarize-notes',
      PUBLIC_ACCESS_RESOURCES: 'All Notes',
    },
  });

  test("lists and runs neither app's entry of those names, and still a name one app has", async ({ server }) => {
    const client = await server.createClient();
    try {
      const tools = await client.tools.list();
      const prompts = await client.prompts.list();
      const notesCall = await client.tools.call('Notes.list-notes', {});
      const archiveCall = await client.tools.call('archive.list-notes', {});
      const archiveGet = await client.prompts.get('archive.summarize-notes');
      const whoami = await client.tools.call('whoami', {});
      const resources = await client.resources.list();
      const notesRead = await client.resources.read('notes://all');
      const archiveRead = await client.resources.read('archive://all');

      expect(tools.map((tool) => tool.name)).toEqual(['whoami']);
      expect(prompts).toEqual([]);
      expect(notesCall).toBeError();
      expect(JSON.stringify(notesCall.raw)).toContain(NOT_PUBLIC);
      expect(archiveCall).toBeError();
      expect(JSON.stringify(archiveCall.raw)).toContain(NOT_PUBLIC);
      expect(archiveGet.isError).toBe(true);
      expect(JSON.stringify(archiveGet.error)).toContain(NOT_PUBLIC);
      expect(whoami).toBeSuccessful();
      expect(resources).toEqual([]);
      expect(notesRead.error?.message).toContain(NOT_PUBLIC);
      expect(archiveRead.error?.message).toContain(NOT_PUBLIC);
    } finally {
      await client.disconnect();
    }
  });

  test('warns once per shared name at startup, naming the full names', async ({ server }) => {
    const notices = server.getLogs().filter((line) => line.includes('publicAccess.'));

    expect(notices.filter((line) => line.includes('publicAccess.tools lists "list-notes"'))).toHaveLength(1);
    expect(notices.filter((line) => line.includes('publicAccess.prompts lists "summarize-notes"'))).toHaveLength(1);
    expect(notices.filter((line) => line.includes('publicAccess.resources lists "All Notes"'))).toHaveLength(1);
    expect(notices.join('\n')).toContain('"Notes.list-notes", "archive.list-notes"');
    expect(notices.some((line) => line.includes('"whoami"'))).toBe(false);
  });
});

test.describe('publicAccess listing full names', () => {
  test.use({
    ...SERVER,
    env: {
      JWT_SECRET,
      PUBLIC_WITH_ARCHIVE: '1',
      PUBLIC_ACCESS_TOOLS: 'Notes.list-notes',
      PUBLIC_ACCESS_PROMPTS: 'Notes.summarize-notes',
      PUBLIC_ACCESS_RESOURCES: 'archive://all',
    },
  });

  test("lists and runs that app's entry only", async ({ server }) => {
    const client = await server.createClient();
    try {
      const tools = await client.tools.list();
      const prompts = await client.prompts.list();
      const notesCall = await client.tools.call('Notes.list-notes', {});
      const archiveCall = await client.tools.call('archive.list-notes', {});
      const notesGet = await client.prompts.get('Notes.summarize-notes');
      const archiveGet = await client.prompts.get('archive.summarize-notes');
      const resources = await client.resources.list();
      const notesRead = await client.resources.read('notes://all');
      const archiveRead = await client.resources.read('archive://all');

      expect(tools.map((tool) => tool.name)).toEqual(['Notes.list-notes']);
      expect(prompts.map((prompt) => prompt.name)).toEqual(['Notes.summarize-notes']);
      expect(notesCall).toBeSuccessful();
      expect(archiveCall).toBeError();
      expect(JSON.stringify(archiveCall.raw)).toContain(NOT_PUBLIC);
      expect(notesGet.isSuccess).toBe(true);
      expect(archiveGet.isError).toBe(true);
      expect(resources.map((resource) => resource.uri)).toEqual(['archive://all']);
      expect(archiveRead).toBeSuccessful();
      expect(notesRead.error?.message).toContain(NOT_PUBLIC);
      expect(server.getLogs().filter((line) => line.includes('publicAccess.'))).toEqual([]);
    } finally {
      await client.disconnect();
    }
  });

  test("completes the prompt its full name names, and refuses the other app's as prompts/get does", async ({
    server,
  }) => {
    const client = await server.createClient();
    try {
      const notesCompletion = await client.raw.request(completeFormat('Notes.summarize-notes'));
      const archiveCompletion = await client.raw.request(completeFormat('archive.summarize-notes'));
      const archiveGet = await client.prompts.get('archive.summarize-notes');

      expect(notesCompletion.error).toBeUndefined();
      expect(notesCompletion.result).toMatchObject({ completion: { values: ['brief'] } });
      expect(archiveGet.error?.message).toContain(NOT_PUBLIC);
      expect(archiveCompletion.result).toBeUndefined();
      expect(contractOf(archiveCompletion.error)).toEqual(contractOf(archiveGet.error));
    } finally {
      await client.disconnect();
    }
  });
});
