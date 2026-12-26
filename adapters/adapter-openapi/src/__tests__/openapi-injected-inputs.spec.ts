/**
 * An injected value fills every parameter and top-level body field of its name: with `id` in the query and in the body,
 * the tool has the inputs `queryId` and `bodyId`.
 */
import { FrontMcpToolTokens } from '@frontmcp/sdk';

import OpenapiAdapter from '../openapi.adapter';
import type { OpenApiAdapterOptions } from '../openapi.types';
import { createMockLogger } from './fixtures';

type Schema = Record<string, unknown>;
type Transforms = OpenApiAdapterOptions['inputTransforms'];

const text = { type: 'string' };
const note = { type: 'object', properties: { id: text, title: text } };
const operation = (operationId: string, schema: Schema = note, required = false) => ({
  post: {
    operationId,
    parameters: [{ name: 'id', in: 'query', required, schema: text }],
    requestBody: { required, content: { 'application/json': { schema } } },
    responses: { '200': { description: 'ok' } },
  },
});

type Operation = ReturnType<typeof operation>;

const withPost = (operationId: string, more: Schema): Operation => {
  const { post } = operation(operationId);
  return { post: { ...post, ...more } };
};

async function start(
  inputTransforms: Transforms,
  operations = [operation('addNote')],
  options: Partial<OpenApiAdapterOptions> = {},
) {
  const logger = createMockLogger();
  const adapter = new OpenapiAdapter({
    name: 'notes',
    baseUrl: 'https://api.example.com',
    spec: {
      openapi: '3.0.3',
      info: { title: 'Notes', version: '1.0.0' },
      components: { securitySchemes: { id: { type: 'apiKey', in: 'header', name: 'X-Key' } } },
      paths: Object.fromEntries(operations.map((item) => [`/${Object.values(item)[0].operationId}`, item])),
    },
    inputTransforms,
    logger,
    ...options,
  } as unknown as OpenApiAdapterOptions);
  const { tools = [] } = await adapter.fetch();
  const [schema] = tools.map(
    (tool) =>
      (tool as unknown as Record<symbol, { rawInputSchema: { properties: Schema; required?: string[] } }>)[
        FrontMcpToolTokens.metadata
      ].rawInputSchema,
  );
  return {
    run: (tools[0] as unknown as () => (input: object, context: object) => Promise<unknown>)(),
    schema,
    inputs: Object.keys(schema.properties),
    warnings: logger.warn.mock.calls.map(([message]) => String(message)),
  };
}

/** The query and the body of the request that a call of the first tool sends. */
async function sentBy({ run }: Awaited<ReturnType<typeof start>>, input: object = {}) {
  const fetched = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}));
  await run(input, { context: { authInfo: {} } });
  const [[url, request]] = fetched.mock.calls;
  fetched.mockRestore();
  const query = decodeURIComponent(new URL(String(url)).search);
  return request?.body ? { query, body: String(request.body) } : { query };
}

describe('an input transform for a name the document has in more than one place', () => {
  const id = { inputKey: 'id', inject: () => '7' };
  const filled =
    '[OpenAPI Adapter: notes] inputTransforms: an injected value fills every parameter and top-level body field of its ' +
    'name:';

  it('is named once at startup, with the inputs it fills', async () => {
    for (const inputTransforms of [
      { global: [id] },
      { perTool: { addNote: [id], addList: [id] } },
      { generator: () => [id] },
    ]) {
      const { warnings, inputs } = await start(inputTransforms, [operation('addNote'), operation('addList')]);

      expect(inputs).toEqual(['title']);
      expect(warnings).toEqual([`${filled} 'id' (addList: queryId, bodyId; addNote: queryId, bodyId)`]);
    }
  });

  it('names ten tools at most, and the number of the others', async () => {
    const operations = Array.from({ length: 12 }, (_, index) => operation(`add${index + 10}`));
    const { warnings } = await start({ global: [id] }, operations);

    expect(warnings).toEqual([
      expect.stringMatching(/ 'id' \(add10: queryId, bodyId; .*add19: queryId, bodyId; and 2 more\)$/),
    ]);
  });

  it('is one line for every name, with ten names at most, each in one line and cut to a hundred characters', async () => {
    const names = Array.from({ length: 12 }, (_, index) => `${index + 10}\n${'x'.repeat(200)}`);
    const properties = Object.fromEntries(names.map((name) => [name, text]));
    const item = operation('addNote', { type: 'object', properties });
    item.post.parameters = names.map((name) => ({ name, in: 'query', required: false, schema: text }));
    const global = names.map((inputKey) => ({ inputKey, inject: () => '7' }));
    const { warnings } = await start({ global }, [item]);

    expect(warnings).toHaveLength(1);
    expect(warnings[0].match(/'\d\d\\nx{97}\.\.\.'/g)).toHaveLength(10);
    expect(warnings[0]).toMatch(/, and 2 more$/);
    expect(warnings[0]).not.toContain('\n');
  });

  it('fills the property of a body that is one input, which the tool does not list', async () => {
    const { warnings, schema } = await start({ global: [id] }, [
      operation('addNote', { ...note, additionalProperties: true }),
    ]);

    expect(Object.keys(schema.properties)).toEqual(['body']);
    expect(Object.keys((schema.properties['body'] as { properties: Schema }).properties)).toEqual(['title']);
    expect(warnings).toEqual([`${filled} 'id' (addNote: id, body.id)`]);
  });

  it('fills an object whose properties a form sends as fields of their own, and each name once', async () => {
    const encoding = { author: { style: 'form' }, editor: { style: 'form' } };
    const schema = { type: 'object', properties: { author: note, editor: note } };
    const item = operation('addNote');
    item.post.parameters = [];
    Object.assign(item.post.requestBody, { content: { 'application/x-www-form-urlencoded': { schema, encoding } } });
    const fetched = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}));
    const { run, schema: listed, warnings } = await start({ global: [id] }, [item]);
    await run({ author: { title: 'a' }, editor: {} }, { context: { authInfo: {} } });
    const [[, request]] = fetched.mock.calls;
    fetched.mockRestore();

    expect(listed.properties['author']).toMatchObject({ properties: { title: text } });
    expect(warnings).toEqual([`${filled} 'id' (addNote: author.id, editor.id)`]);
    expect(String(request?.body)).toBe('title=a&id=7');
  });

  it('is not asked for in an object of a form that is one input', async () => {
    const author = { ...note, required: ['id', 'title'] };
    const schema = { type: 'object', properties: { author }, additionalProperties: true };
    const item = operation('addNote');
    const content = { 'application/x-www-form-urlencoded': { schema, encoding: { author: { style: 'form' } } } };
    Object.assign(item.post.requestBody, { content });
    const { schema: listed } = await start({ global: [id] }, [item]);

    expect((listed.properties['body'] as { properties: Schema }).properties['author']).toEqual({
      type: 'object',
      properties: { title: text },
      required: ['title'],
    });
  });

  it('is in an object, which the tool lists as one when the document names no type', async () => {
    const schema = { properties: { id: text, title: text }, additionalProperties: true };
    const { schema: optional } = await start({ global: [id] }, [operation('addNote', schema)]);
    const { schema: required } = await start({ global: [id] }, [operation('addNote', schema, true)]);

    expect(optional.properties['body']).toMatchObject({ type: ['object', 'null'] });
    expect(required.properties['body']).toMatchObject({ type: 'object' });
  });

  it('names a body that is a list, whose items are not filled', async () => {
    const { warnings } = await start({ global: [id] }, [operation('addNotes', { type: 'array', items: note })]);

    expect(warnings).toEqual([
      '[OpenAPI Adapter: notes] inputTransforms: an injected value is NOT filled in the items of a body that is a list, ' +
        "set it with bodyMapper: 'id' (addNotes: body)",
    ]);
  });

  it('leaves no required input the tool does not list', async () => {
    const { schema } = await start({ global: [id] }, [operation('addNote', { ...note, required: ['id'] }, true)]);

    expect(Object.keys(schema.properties)).toEqual(['title']);
    expect(schema).not.toHaveProperty('required');
  });

  it('can name one of the inputs, and fills that one', async () => {
    const fetched = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}));
    const { run, inputs, warnings } = await start({ global: [{ inputKey: 'queryId', inject: () => '7' }] });
    await run({ title: 'a' }, { context: { authInfo: {} } });
    const [[url]] = fetched.mock.calls;
    fetched.mockRestore();

    expect(inputs).toEqual(['bodyId', 'title']);
    expect(warnings).toEqual([]);
    expect(String(url)).toBe('https://api.example.com/addNote?id=7');
  });

  describe('in an optional object that a call leaves out', () => {
    const open = { ...note, additionalProperties: true };
    const inBody = (schema: Schema, inputTransforms: Transforms = { global: [id] }) =>
      start(inputTransforms, [operation('addNote', schema)]);
    const inQuery = (schema: Schema, inputKey = 'id', more: Schema = {}) => {
      const parameters = [{ name: 'filter', in: 'query', schema, ...more }];
      return start({ global: [{ ...id, inputKey }] }, [withPost('addNote', { parameters, requestBody: undefined })]);
    };

    it('is sent in a body of its own, as when each property is an input', async () => {
      for (const schema of [note, open, { ...open, required: ['id'] }]) {
        expect(await sentBy(await inBody(schema))).toEqual({ query: '?id=7', body: '{"id":"7"}' });
      }
    });

    it('is sent as a parameter of its own', async () => {
      const brackets = await inQuery(note, 'filter[id]', { style: 'deepObject', explode: true });
      const withRequired = await inQuery({ ...note, required: ['title'] });

      expect(await sentBy(await inQuery(note))).toEqual({ query: '?id=7' });
      expect(await sentBy(brackets)).toEqual({ query: '?filter[id]=7' });
      expect(await sentBy(withRequired)).toEqual({ query: '' });
    });

    it('is sent with the default of the document, and with the other injected values', async () => {
      const properties = { ...note.properties, team: text };
      const both = { global: [id, { inputKey: 'team', inject: () => '8' }] };
      const withDefault = await inBody({ ...open, required: ['title'], default: { title: 'a', id: '1' } });
      const withTeam = await inBody({ ...open, properties, required: ['id', 'team'] }, both);

      expect(await sentBy(withDefault)).toEqual({ query: '?id=7', body: '{"title":"a","id":"7"}' });
      expect(await sentBy(withTeam)).toEqual({ query: '?id=7', body: '{"id":"7","team":"8"}' });
    });

    it.each<[string, Schema]>([
      ['requires another property', { ...open, required: ['title'] }],
      ['requires another property in a part', { ...open, allOf: [{ required: ['title'] }] }],
      ['requires another property in every variant', { ...open, anyOf: [{ required: ['title'] }] }],
      ['names it in one of its variants', { oneOf: [note, { type: 'object', required: ['title'] }] }],
      ['does not name it', { type: 'object', additionalProperties: true }],
      ['takes no object', { ...open, type: 'string' }],
    ])('is sent in no body where the schema %s', async (_case, schema) => {
      expect(await sentBy(await inBody(schema))).toEqual({ query: '?id=7' });
    });

    it('is sent in no body when the transform has no value, and in none with GET', async () => {
      const withoutValue = await inBody(open, { global: [{ inputKey: 'id', inject: () => undefined }] });
      const { post } = operation('listNotes', open);
      const withGet = await start({ global: [id] }, [{ get: post } as unknown as Operation]);

      expect(await sentBy(withoutValue)).toEqual({ query: '' });
      expect(await sentBy(withGet)).toEqual({ query: '?id=7' });
    });
  });

  it('is sent in the object of a form that a call leaves out, and in a form of its own', async () => {
    const inForm = (more: Schema) => {
      const schema = { type: 'object', properties: { author: note, title: text }, ...more };
      const content = { 'application/x-www-form-urlencoded': { schema, encoding: { author: { style: 'form' } } } };
      return start({ global: [id] }, [withPost('addNote', { parameters: [], requestBody: { content } })]);
    };
    const open = await inForm({ additionalProperties: true });
    const withRequired = await inForm({ additionalProperties: true, required: ['title'] });

    expect(await sentBy(await inForm({}))).toEqual({ query: '', body: 'id=7' });
    expect(await sentBy(open)).toEqual({ query: '', body: 'id=7' });
    expect(await sentBy(withRequired)).toEqual({ query: '' });
    for (const started of [open, withRequired]) {
      expect(await sentBy(started, { body: { title: 'a' } })).toEqual({ query: '', body: 'title=a&id=7' });
    }
  });

  describe('that is the input of a security scheme in another tool', () => {
    const options = { securitySchemesInInput: ['id'] };
    const withKey = withPost('listKeys', { parameters: [], requestBody: undefined, security: [{ id: [] }] });
    const linesOf = (warnings: string[]) => warnings.filter((line) => line.includes('inputTransforms:'));

    it('is sent in the one input of the name', async () => {
      const inQuery = withPost('getNote', { requestBody: undefined });
      const started = await start({ global: [id] }, [inQuery, withKey], options);

      expect(linesOf(started.warnings)).toEqual([]);
      expect(await sentBy(started)).toEqual({ query: '?id=7' });
    });

    it.each<[string, Schema, string, object]>([
      ['inputs', note, 'queryId, bodyId', { title: 'a' }],
      ['one input', { ...note, additionalProperties: true }, 'body.id', { body: { title: 'a' } }],
    ])(
      'is sent in no field of a body that is %s, and the tool does not list it',
      async (_kind, schema, places, input) => {
        const item = operation('addNote', schema);
        if (places === 'body.id') item.post.parameters = [];
        const started = await start({ global: [id] }, [item, withKey], options);

        expect(JSON.stringify(started.schema)).not.toContain('"id"');
        expect(linesOf(started.warnings)).toEqual([
          '[OpenAPI Adapter: notes] inputTransforms: the value injected for a credential is not sent in a parameter or ' +
            'body field of its name, which the tool does not list; fill one with a transform for its own input: ' +
            `'id' (addNote: ${places})`,
        ]);
        expect(await sentBy(started, input)).toEqual({ query: '', body: '{"title":"a"}' });
        expect(await sentBy(started)).toEqual({ query: '' });
      },
    );

    it('is sent where a transform for the tool says so', async () => {
      const perTool = { addNote: [{ inputKey: 'id', inject: () => '8' }] };
      const started = await start({ global: [id], perTool }, [operation('addNote'), withKey], options);

      expect(linesOf(started.warnings)).toEqual([`${filled} 'id' (addNote: queryId, bodyId)`]);
      expect(await sentBy(started)).toEqual({ query: '?id=8', body: '{"id":"8"}' });
    });
  });
});
