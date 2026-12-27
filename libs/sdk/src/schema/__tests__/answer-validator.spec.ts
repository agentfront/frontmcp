import 'reflect-metadata';

import { createMockLogger } from '../../__test-utils__/fixtures/flow.fixtures';
import { Tool, ToolContext } from '../../common';
import { create } from '../../direct/create';
import { McpClientService } from '../../remote-mcp/mcp-client.service';
import { answerValidatorOf } from '../answer-validator';

const NOTES = {
  type: 'object',
  properties: {
    notes: { type: 'array', items: { type: 'string', pattern: '^[a-z]+ .*[a-z]+!' } },
    count: { type: 'number' },
  },
  required: ['count'],
};
/** Takes the pattern some 200 million steps, and does not match in the end. */
const LONG = `note ${'a'.repeat(20_000)}`;

/** An answer as an API gives it: FrontMCP lists its schema and leaves the check to the client. */
@Tool({
  name: 'get_notes',
  inputSchema: {},
  ...({ rawOutputSchema: NOTES } as object),
})
class GetNotesTool extends ToolContext {
  static answer: Record<string, unknown> = {};
  async execute() {
    return GetNotesTool.answer;
  }
}

describe('answerValidatorOf', () => {
  it('checks an answer with its schema, and gives on one that takes too long to match, with a debug line', () => {
    const logger = createMockLogger();
    const check = answerValidatorOf('The remote app "crm"', logger).getValidator(NOTES);
    const answer = { notes: ['a b!', LONG] };

    expect(check({ notes: ['a b!'], count: 1 })).toMatchObject({ valid: true, data: { notes: ['a b!'], count: 1 } });
    expect(check({ notes: ['b'], count: 1 })).toMatchObject({ valid: false, errorMessage: expect.any(String) });
    expect(logger.debug).not.toHaveBeenCalled();
    expect(check(answer)).toEqual({ valid: true, data: answer, errorMessage: undefined });
    expect((logger.debug as jest.Mock).mock.calls).toEqual([
      [
        'The remote app "crm" gave an answer that is not checked with its outputSchema: ' +
          'a text of it can take too long to match with the pattern ^[a-z]+ .*[a-z]+! at /properties/notes/items',
      ],
    ]);
  });

  it('checks an answer with a schema that has references', () => {
    const logger = createMockLogger();
    const comment = { type: 'object', properties: { text: { type: 'string' }, reply: { $ref: '#/$defs/comment' } } };
    const thread = { type: 'object', properties: { thread: { $ref: '#/$defs/comment' } }, $defs: { comment } };
    const check = answerValidatorOf('The remote app "crm"', logger).getValidator(thread);

    expect(check({ thread: { reply: { text: 'done' } } })).toMatchObject({ valid: true });
    expect(check({ thread: { reply: { text: 5 } } })).toMatchObject({
      valid: false,
      errorMessage: 'data/thread/reply/text must be string',
    });
    expect(logger.debug).not.toHaveBeenCalled();
  });

  it('refuses a schema that is not one before the call', () => {
    const validator = answerValidatorOf('A tool of this server', createMockLogger());

    expect(() => validator.getValidator({ properties: { a: { $ref: '#/$defs/missing' } } })).toThrow(/missing/);
  });

  it('refuses a schema with a pattern and a keyword that is not followed before the call', () => {
    const { getValidator } = answerValidatorOf('A tool of this server', createMockLogger());
    const $defs = { note: { $anchor: 'note', type: 'string', pattern: '^[a-z]+$' } };
    const schema = { $defs, properties: { note: { $ref: '#note' } } };

    expect(getValidator(schema)({ note: 'a' }).valid).toBe(true);
    expect(getValidator(schema)({ note: 'A' }).valid).toBe(false);
    expect(() => getValidator({ ...schema, items: NOTES.properties.notes.items })).toThrow(
      'An outputSchema with the keyword $ref at /properties/note is not checked',
    );
  });

  it('checks each answer with the schema it was given, where several have the same $id', () => {
    const { getValidator } = answerValidatorOf('A tool of this server', createMockLogger());
    const $id = 'https://example.com/answer.json';
    const text = getValidator({ $id, type: 'string' });
    const count = getValidator({ $id, type: 'number' });

    expect([text('a').valid, count('a').valid]).toEqual([true, false]);
    expect([text(1).valid, count(1).valid]).toEqual([false, true]);
    expect(() => getValidator({ $ref: $id })).toThrow(/answer\.json/);
  });

  it.each(['https://json-schema.org/tool-answer', 'https://json-schema.org/draft/2020-12/answer#'])(
    'checks an answer with a schema that refers to itself by its $id, %s',
    ($id) => {
      const { getValidator } = answerValidatorOf('A tool of this server', createMockLogger());
      const done = { $ref: `${$id.replace('#', '')}#/$defs/flag` };
      const check = getValidator({ $id, properties: { done }, $defs: { flag: { type: 'boolean' } } });

      expect([check({ done: true }).valid, check({ done: 'yes' }).valid]).toEqual([true, false]);
    },
  );

  it.each([
    ['https://json-schema.org/draft/2020-12/schema', 'meta/validation'],
    ['https://json-schema.org/draft/2019-09/schema', 'meta/validation'],
    ['http://json-schema.org/draft-07/schema#', '#/definitions/limit'],
  ])('checks an answer with its own schema where the $id of that is %s', ($id, $ref) => {
    const { getValidator } = answerValidatorOf('A tool of this server', createMockLogger());
    const definitions = { limit: { properties: { maximum: { type: 'number' } } } };
    const check = getValidator({ $schema: $id, $id, required: ['maximum'], allOf: [{ $ref }], definitions });

    expect([check({ maximum: 5 }).valid, check({ maximum: 'five' }).valid, check({}).valid]).toEqual([
      true,
      false,
      false,
    ]);
  });

  it('is what connect() checks the answers of tools with', async () => {
    const server = await create({ info: { name: 'notes', version: '1.0.0' }, tools: [GetNotesTool] });
    const client = await server.connect();
    try {
      await client.listTools();
      GetNotesTool.answer = { notes: [LONG], count: 1 };
      await expect(client.callTool('get_notes', {})).resolves.toBeDefined();
      GetNotesTool.answer = { notes: ['b'], count: 1 };
      await expect(client.callTool('get_notes', {})).rejects.toThrow(/output schema/);
    } finally {
      await client.close();
      await server.dispose();
    }
  });

  it('is what the answers of a remote app are checked with', async () => {
    const answers = [
      { notes: [LONG], count: 1 },
      { notes: ['b'], count: 1 },
    ];
    const fetching = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      if (init?.method !== 'POST') return new Response(null, { status: 405 });
      const { id, method } = JSON.parse(String(init.body)) as { id?: number; method: string };
      if (id === undefined) return new Response(null, { status: 202 });
      const results: Record<string, () => unknown> = {
        initialize: () => ({
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'crm', version: '1' },
        }),
        'tools/list': () => ({ tools: [{ name: 'get_notes', inputSchema: { type: 'object' }, outputSchema: NOTES }] }),
        'tools/call': () => ({ content: [], structuredContent: answers.shift() }),
      };
      return Response.json({ jsonrpc: '2.0', id, result: results[method]?.() ?? {} });
    });
    const service = new McpClientService(createMockLogger(), { enableHealthCheck: false, enableAutoReconnect: false });
    try {
      await service.connect({ appId: 'crm', name: 'crm', transportType: 'http', url: 'http://remote.test/mcp' });

      await expect(service.callTool('crm', 'get_notes', {})).resolves.toMatchObject({
        structuredContent: { notes: [LONG], count: 1 },
      });
      await expect(service.callTool('crm', 'get_notes', {})).rejects.toThrow(/output schema/);
    } finally {
      await service.dispose();
      fetching.mockRestore();
    }
  });
});
