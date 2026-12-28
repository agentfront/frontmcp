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

  it.each([
    ['an unknown type', { type: 'total' }],
    ['a pattern that is none', { type: 'string', pattern: '(' }],
    ['a $ref that is no text', { $ref: 5 }],
    ['a $dynamicRef that is no text', { $dynamicRef: 5 }],
  ])('refuses a schema with %s before the call', (_name, value) => {
    const logger = createMockLogger();
    const { getValidator } = answerValidatorOf('The server', logger);

    expect(() => getValidator({ properties: { value } })).toThrow();
    expect(() =>
      getValidator({ properties: { value, notes: NOTES.properties.notes, note: { $ref: '#a' } } }),
    ).toThrow();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each<[string, object, string]>([
    [
      'a $ref that leads nowhere',
      { properties: { a: { $ref: '#/$defs/missing' } } },
      "can't resolve reference #/$defs/missing from id #",
    ],
    [
      'a $ref to a const',
      { properties: { a: { $ref: '#/properties/b/const' }, b: { const: { type: 'string' } } } },
      'A JSON Schema cannot be checked with a $ref to the value of a const or an enum',
    ],
    [
      'another dialect',
      { $schema: 'http://json-schema.org/draft-04/schema#', properties: { a: { type: 'string' } } },
      'JSON Schema declares an unsupported dialect',
    ],
  ])('gives on the answers for a schema with %s, with one warning', (_name, schema, reason) => {
    const logger = createMockLogger();
    const { getValidator } = answerValidatorOf('The remote app "crm"', logger);

    for (const check of [getValidator(schema), getValidator({ ...schema })]) {
      expect(check({ a: 5 })).toEqual({ valid: true, data: { a: 5 }, errorMessage: undefined });
    }
    expect(jest.mocked(logger.warn).mock.calls).toEqual([
      [
        expect.stringContaining(
          `The remote app "crm" has a tool whose answers are not checked with its output schema: ${reason}`,
        ),
      ],
    ]);
    expect(logger.debug).not.toHaveBeenCalled();
  });

  it('warns of 20 reasons at most, in one short line each', () => {
    const logger = createMockLogger();
    const { getValidator } = answerValidatorOf('The server', logger);

    for (let index = 0; index < 25; index += 1) {
      const $ref = `#/$defs/missing-${index}\u001b[31m${'x'.repeat(1_000)}`;
      expect(getValidator({ properties: { a: { $ref } } })({ a: 5 }).valid).toBe(true);
    }

    const lines = jest.mocked(logger.warn).mock.calls.map(([line]) => String(line));
    expect(lines).toHaveLength(20);
    for (const line of lines) {
      expect(line).toMatch(/: can't resolve reference #\/\$defs\/missing-\d+.{250,}$/);
      expect(line).not.toContain('\u001b');
      expect(line.length).toBeLessThan(400);
    }
  });

  it('gives on the answers for a schema with a pattern and a keyword that is not followed', () => {
    const logger = createMockLogger();
    const { getValidator } = answerValidatorOf('The server', logger);
    const $defs = { note: { $anchor: 'note', type: 'string', pattern: '^[a-z]+$' } };
    const schema = { $defs, properties: { note: { $ref: '#note' } } };

    expect(getValidator(schema)({ note: 'a' }).valid).toBe(true);
    expect(getValidator(schema)({ note: 'A' }).valid).toBe(false);
    expect(getValidator({ ...schema, items: NOTES.properties.notes.items })({ note: LONG }).valid).toBe(true);
    expect(jest.mocked(logger.warn).mock.calls).toEqual([
      [
        'The server has a tool whose answers are not checked with its output schema: ' +
          'the texts for a pattern that can take too long are not counted with $ref at /properties/note',
      ],
    ]);
  });

  it('checks each answer with the schema it was given, where several have the same $id', () => {
    const { getValidator } = answerValidatorOf('The server', createMockLogger());
    const $id = 'https://example.com/answer.json';
    const text = getValidator({ $id, type: 'string' });
    const count = getValidator({ $id, type: 'number' });

    expect([text('a').valid, count('a').valid]).toEqual([true, false]);
    expect([text(1).valid, count(1).valid]).toEqual([false, true]);
    expect(getValidator({ $ref: $id })(1).valid).toBe(true);
  });

  it.each(['https://json-schema.org/tool-answer', 'https://json-schema.org/draft/2020-12/answer#'])(
    'checks an answer with a schema that refers to itself by its $id, %s',
    ($id) => {
      const { getValidator } = answerValidatorOf('The server', createMockLogger());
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
    const { getValidator } = answerValidatorOf('The server', createMockLogger());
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
    const answers: Array<object | undefined> = [
      { notes: [LONG], count: 1 },
      { notes: ['b'], count: 1 },
      { total: 'three' },
      undefined,
    ];
    const tools = [
      { name: 'get_notes', inputSchema: { type: 'object' }, outputSchema: NOTES },
      {
        name: 'get_total',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object', $ref: 'http://remote.test/total' },
      },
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
        'tools/list': () => ({ tools }),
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
      await expect(service.callTool('crm', 'get_total', {})).resolves.toMatchObject({
        structuredContent: { total: 'three' },
      });
      await expect(service.callTool('crm', 'get_total', {})).rejects.toMatchObject({
        originalError: { message: expect.stringContaining('did not return structured content') },
      });
    } finally {
      await service.dispose();
      fetching.mockRestore();
    }
  });
});
