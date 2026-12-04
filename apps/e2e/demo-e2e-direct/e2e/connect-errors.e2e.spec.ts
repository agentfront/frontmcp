/**
 * E2E: a protocol error read through `create().connect()` or `connect()` carries the
 * `MCP error <code>:` prefix once, with its code and data.
 */
import { connect, create, type DirectClient, type DirectMcpServer } from '@frontmcp/sdk';

import SummarizeNotesPrompt from '../src/apps/notes/prompts/summarize-notes.prompt';
import NotesListResource from '../src/apps/notes/resources/notes-list.resource';
import { serverConfig } from '../src/config';

/** The error a request rejects with. */
async function failure(request: Promise<unknown>): Promise<Error & { code?: number; data?: Record<string, unknown> }> {
  return request.then(
    () => {
      throw new Error('expected the request to fail');
    },
    (error: Error & { code?: number; data?: Record<string, unknown> }) => error,
  );
}

describe('Protocol errors through a direct client E2E', () => {
  describe('create().connect()', () => {
    let server: DirectMcpServer;
    let client: DirectClient;

    beforeAll(async () => {
      server = await create({
        info: { name: 'direct-connect-errors', version: '1.0.0' },
        resources: [NotesListResource],
        prompts: [SummarizeNotesPrompt],
      });
      client = await server.connect();
    });

    afterAll(async () => {
      await client.close();
      await server.dispose();
    });

    it('rejects a missing resource with the prefix once', async () => {
      const error = await failure(client.readResource('notes://missing'));

      expect(error.message).toBe('MCP error -32002: Resource not found: notes://missing');
      expect(error.code).toBe(-32002);
      expect(error.data).toMatchObject({ uri: 'notes://missing' });
    });

    it('rejects a missing prompt with the prefix once', async () => {
      const error = await failure(client.getPrompt('missing-prompt'));

      expect(error.message).toMatch(/^MCP error -?\d+: /);
      expect(error.message).not.toMatch(/^MCP error -?\d+: MCP error/);
      expect(error.message).toContain('missing-prompt');
    });
  });

  describe('connect()', () => {
    it('rejects a missing resource with the prefix once', async () => {
      const client = await connect(serverConfig);
      try {
        const error = await failure(client.readResource('notes://missing'));

        expect(error.message).toBe('MCP error -32002: Resource not found: notes://missing');
      } finally {
        await client.close();
      }
    });
  });
});
