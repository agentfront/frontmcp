/**
 * An injected value fills every parameter and top-level body field of its name: with `id` in the query and in the body,
 * the tool has the inputs `queryId` and `bodyId`.
 */
import type { McpOpenAPITool } from 'mcp-from-openapi';

import { FrontMcpToolTokens, InvalidInputError } from '@frontmcp/sdk';

import OpenapiAdapter from '../openapi.adapter';
import { buildRequest } from '../openapi.request';
import type { OpenApiAdapterOptions } from '../openapi.types';
import { createMockLogger } from './fixtures';

type Schema = Record<string, unknown>;
type Transforms = OpenApiAdapterOptions['inputTransforms'];

const text = { type: 'string' };
const anyNames = { type: 'object', additionalProperties: true };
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
      components: {
        schemas: { Titled: { type: 'object', required: ['title'] }, Note: note },
        securitySchemes: {
          id: { type: 'apiKey', in: 'header', name: 'X-Key' },
          key: { type: 'apiKey', in: 'header', name: 'X-Other-Key' },
          queryId: { type: 'apiKey', in: 'header', name: 'X-Query-Key' },
          search: { type: 'apiKey', in: 'query', name: 'key' },
        },
      },
      paths: Object.fromEntries(
        operations.map((item) => {
          const { operationId, parameters } = Object.values(item)[0];
          const inPath = parameters.filter((parameter) => parameter.in === 'path').map(({ name }) => `/{${name}}`);
          return [inPath.length > 0 ? `/notes${inPath.join('')}` : `/${operationId}`, item];
        }),
      ),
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

/** The query of the request that a call of the first tool sends, and its body, key, cookies and path of a note if any. */
async function sentBy({ run }: Awaited<ReturnType<typeof start>>, input: object = {}) {
  const fetched = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}));
  await run(input, { context: { authInfo: {} } });
  const [[url, request]] = fetched.mock.calls;
  fetched.mockRestore();
  const { pathname, search } = new URL(String(url));
  const headers = new Headers(request?.headers);
  const [key, cookie] = [headers.get('x-key'), headers.get('cookie')];
  return {
    query: decodeURIComponent(search),
    ...(pathname.startsWith('/notes/') && { path: pathname }),
    ...(key !== null && { key }),
    ...(cookie !== null && { cookie }),
    ...(request?.body && { body: String(request.body) }),
  };
}

describe('an input transform for a name the document has in more than one place', () => {
  const id = { inputKey: 'id', inject: () => '7' };
  const filled =
    '[OpenAPI Adapter: notes] inputTransforms: an injected value fills every parameter and top-level body field of its ' +
    'name (a list or an object only where the request can carry it):';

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
    const shown = { author: { id: '1', title: 'a' } };
    const schema = { type: 'object', properties: { author }, additionalProperties: true, default: shown };
    const item = operation('addNote');
    const content = { 'application/x-www-form-urlencoded': { schema, encoding: { author: { style: 'form' } } } };
    Object.assign(item.post.requestBody, { content });
    const { schema: listed } = await start({ global: [id] }, [item]);

    expect((listed.properties['body'] as { properties: Schema }).properties['author']).toEqual({
      type: 'object',
      properties: { title: text },
      required: ['title'],
    });
    expect((listed.properties['body'] as Schema)['default']).toEqual({ author: { title: 'a' } });
  });

  it('is sent beside a parameter with a name like it, and an object of which only a part names it', async () => {
    const oneOf = [note, { type: 'object', properties: { title: text } }];
    const parameters = [
      { name: 'ID', in: 'query', schema: text },
      { name: 'filter', in: 'query', schema: { oneOf } },
      { name: 'sort', in: 'query', schema: note },
    ];
    const encoding = { author: { style: 'form' } };
    const inForm = { type: 'object', properties: { ID: text, author: note }, additionalProperties: true };
    const content = { 'application/x-www-form-urlencoded': { schema: inForm, encoding } };
    const started = await start({ global: [id] }, [withPost('addNote', { parameters, requestBody: { content } })]);
    const input = { ID: '1', filter: { title: 'a' }, body: { ID: '2' } };

    expect(await sentBy(started, input)).toEqual({ query: '?ID=1&title=a&id=7', body: 'ID=2&id=7' });
  });

  it('leaves an object in the query a text where the document names no type', async () => {
    const parameters = [{ name: 'filter', in: 'query', schema: { properties: note.properties } }];
    const started = await start({ global: [id] }, [withPost('addNote', { parameters, requestBody: undefined })]);

    expect(await sentBy(started, { filter: 'a text' })).toEqual({ query: '?filter=a text' });
  });

  it('is in an object, which the tool lists as one when the document names no type', async () => {
    const schema = { properties: { id: text, title: text }, additionalProperties: true };
    const { schema: optional } = await start({ global: [id] }, [operation('addNote', schema)]);
    const { schema: required } = await start({ global: [id] }, [operation('addNote', schema, true)]);

    const inPart = { ...schema, allOf: [{ type: 'object' }] };
    const { schema: typed } = await start({ global: [id] }, [operation('addNote', inPart)]);

    expect(optional.properties['body']).toMatchObject({ type: ['object', 'null'] });
    expect(required.properties['body']).toMatchObject({ type: 'object' });
    expect(typed.properties['body']).not.toHaveProperty('type');
  });

  it('names a body that is a list, whose items are not filled', async () => {
    const { warnings } = await start({ global: [id] }, [operation('addNotes', { type: 'array', items: note })]);

    expect(warnings).toEqual([
      '[OpenAPI Adapter: notes] inputTransforms: an injected value is NOT filled in the items of a body that is a list, ' +
        "set it with bodyMapper: 'id' (addNotes: body)",
    ]);
  });

  it('leaves the schema as it is but for the name, and a list of required names that has no other', async () => {
    const listedBody = async (required: string[]) => {
      const body = { required, additionalProperties: true, properties: note.properties, type: 'object' };
      const { schema } = await start({ global: [id] }, [
        withPost('addNote', { parameters: [], requestBody: { content: { 'application/json': { schema: body } } } }),
      ]);
      return JSON.stringify(schema.properties['body']);
    };
    const { schema: split } = await start({ global: [id] }, [
      operation('addNote', { ...note, required: ['id'] }, true),
    ]);

    expect(split.properties).toEqual({ title: expect.objectContaining(text) });
    expect(Object.keys(split)).toEqual(['type', 'properties', 'additionalProperties']);
    expect(await listedBody(['id'])).toMatch(
      /^{"additionalProperties":true,"properties":{"title":{"type":"string"}},"type":"object"/,
    );
    expect(await listedBody([])).toMatch(/^{"required":\[\],"additionalProperties":true,/);
    expect(await listedBody(['title', 'id'])).toMatch(/^{"required":\["title"\],"additionalProperties":true,/);
  });

  it('is in no example and no default of an object the tool lists', async () => {
    const shown = { id: '1', title: 'a' };
    const schema = { ...note, additionalProperties: true, default: shown, examples: [shown, 'a'] };
    const listed = await start({ global: [id] }, [operation('addNote', schema)]);
    const inPart = await start({ global: [id] }, [
      operation('addNote', { oneOf: [note, { type: 'object', required: ['title'] }], default: shown }),
    ]);
    const title = { title: 'a' };

    const { default: byDefault, examples } = listed.schema.properties['body'] as Schema;
    expect([byDefault, examples]).toEqual([title, [title, 'a']]);
    expect((inPart.schema.properties['body'] as Schema)['default']).toEqual(title);
  });

  it('stays in a schema of which a part asks for it', async () => {
    const schema = { ...note, additionalProperties: true, allOf: [{ required: ['id'] }], minProperties: 2 };
    const started = await start({ global: [id] }, [operation('addNote', schema)]);

    expect(started.schema.properties['body']).toMatchObject({ properties: note.properties, minProperties: 2 });
    expect(await sentBy(started, { body: { id: '1', title: 'a' } })).toEqual({
      query: '?id=7',
      body: '{"title":"a","id":"7"}',
    });
  });

  it('is none of the properties a call has to give', async () => {
    const schema = { ...note, additionalProperties: true, minProperties: 2 };
    const started = await start({ global: [id], perTool: { addNote: [id] } }, [operation('addNote', schema)]);

    expect(started.schema.properties['body']).toMatchObject({ minProperties: 1 });
    expect(await sentBy(started, { body: { title: 'a' } })).toEqual({ query: '?id=7', body: '{"title":"a","id":"7"}' });
    await expect(sentBy(started, { body: {} })).rejects.toThrow('body');
  });

  it('counts among the properties a call has to give when a credential has the name', async () => {
    const schema = { ...note, additionalProperties: true, minProperties: 1 };
    const item = operation('addNote', schema, true);
    const secured = { post: { ...item.post, parameters: [], security: [{ id: [] }] } };
    const started = await start({ global: [id] }, [secured], { securitySchemesInInput: ['id'] });

    expect(started.schema.properties['body']).toMatchObject({ minProperties: 1 });
    expect(await sentBy(started, { body: { title: 'a' } })).toEqual({ query: '', key: '7', body: '{"title":"a"}' });
    await expect(sentBy(started, { body: {} })).rejects.toThrow('body');
  });

  it('is sent for a tool whose input schema another option changes', async () => {
    const schemaTransforms: OpenApiAdapterOptions['schemaTransforms'] = {
      input: { global: (schema) => ({ ...schema, description: 'A note' }) },
    };
    const operations = [withPost('addNote', { parameters: [] })];
    const tool = await start({ global: [id] }, operations, { schemaTransforms });

    expect(tool.schema).toMatchObject({ description: 'A note' });
    expect(await sentBy(tool, { title: 'a' })).toEqual({ query: '', body: '{"id":"7","title":"a"}' });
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

  it('leaves an object that another transform fills as that one gives it', async () => {
    const body = { inputKey: 'body', inject: () => ({ title: 'a' }) };
    const started = await start({ global: [body, id] }, [
      operation('addNote', { ...note, additionalProperties: true }),
    ]);

    expect(await sentBy(started)).toEqual({ query: '?id=7', body: '{"title":"a"}' });
  });

  it('leaves an object of a form that another transform fills as that one gives it', async () => {
    const author = { inputKey: 'author', inject: () => ({ name: 'b' }) };
    const schema = { type: 'object', properties: { author: note, title: text }, additionalProperties: true };
    const content = { 'application/x-www-form-urlencoded': { schema, encoding: { author: { style: 'form' } } } };
    const item = withPost('addNote', { parameters: [], requestBody: { content } });
    const started = await start({ global: [author, id] }, [item]);

    expect(await sentBy(started, { body: { title: 'a' } })).toEqual({ query: '', body: 'title=a&name=b' });
  });

  it('is not the input of a credential that is sent under the name', async () => {
    const item = withPost('listKeys', { parameters: [], requestBody: undefined, security: [{ id: [] }] });
    const { inputs } = await start({ global: [{ ...id, inputKey: 'X-Key' }] }, [item], {
      securitySchemesInInput: ['id'],
    });

    expect(inputs).toEqual(['id']);
  });

  it('does not make a required object that is sent as null', async () => {
    const parameters = [{ name: 'filter', in: 'query', required: true, schema: { ...note, nullable: true } }];
    const started = await start({ global: [id] }, [withPost('addNote', { parameters, requestBody: undefined })]);

    await expect(sentBy(started, { filter: null })).rejects.toThrow('filter');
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
      const onlyId = { type: 'object', properties: { id: text } };
      const nullable = { ...open, nullable: true };
      for (const schema of [onlyId, open, nullable, { ...open, required: ['id'] }, { ...open, minProperties: 1 }]) {
        expect(await sentBy(await inBody(schema))).toEqual({ query: '?id=7', body: '{"id":"7"}' });
      }
    });

    it('is sent in a body the document requires, and as the one input of the name in every body', async () => {
      const required = await start({ global: [id] }, [operation('addNote', note, true)]);
      const requiredId = await start({ global: [id] }, [operation('addNote', { ...note, required: ['id'] }, true)]);
      const content = { 'application/json': { schema: { ...note, required: ['title'] } } };
      const inBodyAlone = await start({ global: [id] }, [
        withPost('addNote', { parameters: [], requestBody: { content } }),
      ]);

      expect(await sentBy(required)).toEqual({ query: '?id=7', body: '{"id":"7"}' });
      expect(await sentBy(requiredId)).toEqual({ query: '?id=7', body: '{"id":"7"}' });
      expect(await sentBy(inBodyAlone)).toEqual({ query: '', body: '{"id":"7"}' });
    });

    it('is sent in a body whose properties are inputs when a call gives one of them, or a transform does', async () => {
      const started = await inBody({ ...note, required: ['title'] });
      const title = { inputKey: 'title', inject: () => 'b' };

      expect(await sentBy(started)).toEqual({ query: '?id=7' });
      expect(await sentBy(started, { title: 'a' })).toEqual({ query: '?id=7', body: '{"id":"7","title":"a"}' });
      expect(await sentBy(await inBody(note, { global: [id, title] }))).toEqual({
        query: '?id=7',
        body: '{"id":"7","title":"b"}',
      });
    });

    it('is sent as a parameter of its own', async () => {
      const inBrackets = { style: 'deepObject', explode: true };
      const brackets = await inQuery({ ...note, required: ['id'] }, 'filter[id]', inBrackets);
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

    it('is sent without the default when the call gives one of its names in another object', async () => {
      const fields = { type: 'object', properties: { id: text, title: text } };
      const parameters = [
        { name: 'first', in: 'query', schema: { ...fields, default: { title: 'd' } } },
        { name: 'second', in: 'query', schema: { type: 'object', properties: { title: text } } },
      ];
      const started = await start({ global: [id] }, [withPost('listNotes', { parameters, requestBody: undefined })]);

      expect(await sentBy(started, { second: { title: 't' } })).toEqual({ query: '?id=7&title=t' });
      expect(await sentBy(started)).toEqual({ query: '?title=d&id=7' });
    });

    it('is never left out for what the call gives in another object', async () => {
      const fields = { type: 'object', properties: { id: text, title: text }, required: ['title'] };
      const parameters = [
        { name: 'first', in: 'query', schema: { ...fields, default: { title: 'd' } } },
        { name: 'second', in: 'query', schema: { type: 'object', properties: { title: text } } },
      ];
      const started = await start({ global: [id] }, [withPost('listNotes', { parameters, requestBody: undefined })]);

      await expect(sentBy(started, { second: { title: 't' } })).rejects.toThrow("query parameter 'first'");
    });

    it('is sent once when the default of the document has the name of a parameter beside the object', async () => {
      const title = { inputKey: 'title', inject: () => '8' };
      const filterWith = (byDefault: Schema) => ({
        name: 'filter',
        in: 'query',
        schema: { ...note, properties: { ...note.properties, team: text }, default: byDefault },
      });
      const inList = (transforms: object[], byDefault: Schema) =>
        start({ global: transforms } as Transforms, [
          withPost('listNotes', {
            parameters: [{ name: 'id', in: 'query', schema: text }, filterWith(byDefault)],
            requestBody: undefined,
          }),
        ]);

      expect(await sentBy(await inList([id, title], { id: '1', team: '2' }))).toEqual({
        query: '?id=7&team=2&title=8',
      });
      expect(await sentBy(await inList([id, title], { ID: '1' }))).toEqual({ query: '?id=7&title=8' });
      // The object is left out when its default has the name of a parameter of the call
      for (const byDefault of [{ id: '1' }, { ID: '1' }]) {
        const started = await inList([title], byDefault);

        expect(await sentBy(started)).toEqual({ query: '' });
        expect(await sentBy(started, { id: '3' })).toEqual({ query: '?id=3' });
        expect(await sentBy(started, { filter: { team: '2' } })).toEqual({ query: '?team=2&title=8' });
      }
    });

    it('is sent with the default of a form, unless that has the name of a field beside it', async () => {
      const team = { inputKey: 'team', inject: () => '8' };
      const author = { type: 'object', properties: { name: text, team: text, title: text } };
      const inForm = (byDefault: Schema) => {
        const schema = { type: 'object', properties: { author, title: text }, additionalProperties: true };
        const encoding = { author: { style: 'form' } };
        const content = {
          'application/x-www-form-urlencoded': { schema: { ...schema, default: byDefault }, encoding },
        };
        return start({ global: [team] }, [withPost('addNote', { parameters: [], requestBody: { content } })]);
      };

      expect(await sentBy(await inForm({ title: 'a', team: '1', author: { name: 'b', team: '2' } }))).toEqual({
        query: '',
        body: 'title=a&name=b&team=8',
      });
      const withTwoTitles = await inForm({ title: 'a', author: { title: 'b' } });
      expect(await sentBy(withTwoTitles)).toEqual({ query: '' });
      expect(await sentBy(withTwoTitles, { body: { title: 'c' } })).toEqual({ query: '', body: 'title=c&team=8' });
    });

    it.each<[string, Schema]>([
      ['requires another property', { ...open, required: ['title'] }],
      ['requires another property in a part', { ...open, allOf: [{ required: ['title'] }] }],
      ['requires another property in every variant', { ...open, anyOf: [{ required: ['title'] }] }],
      ['requires two properties', { ...open, minProperties: 2 }],
      ['requires two properties and has it in its default', { ...open, minProperties: 2, default: { id: '1' } }],
      ['requires another property beside it', { ...open, dependentRequired: { id: ['title'] } }],
      ['requires another property beside it in a part', { ...open, dependentSchemas: { id: { required: ['title'] } } }],
      ['requires another property on a condition', { ...open, if: {}, then: { required: ['title'] } }],
      ['requires another property without a condition', { ...open, if: false, else: { required: ['title'] } }],
      ['names it in one of its variants', { oneOf: [note, { type: 'object', required: ['title'] }] }],
      [
        'names it in one of its variants and in its default',
        { oneOf: [note, { required: ['title'] }], default: { id: '1' } },
      ],
      ['does not name it', { type: 'object', additionalProperties: true }],
      ['takes no object', { ...open, type: 'string' }],
      ['takes no property', { ...open, maxProperties: 0 }],
      ['takes no property in a part', { ...open, allOf: [{ maxProperties: 0 }] }],
      ['takes one property and has another in its default', { ...open, maxProperties: 1, default: { title: 'a' } }],
    ])('is sent in no body where the schema %s', async (_case, schema) => {
      expect(await sentBy(await inBody(schema))).toEqual({ query: '?id=7' });
    });

    it('is sent in no body whose schema refers to another', async () => {
      const item = operation('addNote', { ...open, allOf: [{ $ref: '#/components/schemas/Titled' }] });
      const started = await start({ global: [id] }, [item], { loadOptions: { dereference: false } });

      expect(await sentBy(started)).toEqual({ query: '?id=7' });
    });

    it('is sent in no body that requires a name whose transform has no value', async () => {
      const properties = { ...note.properties, team: text };
      for (const value of [undefined, null]) {
        const both = { global: [id, { inputKey: 'team', inject: () => value }] };
        const started = await inBody({ ...open, properties, required: ['id', 'team'] }, both);

        expect(await sentBy(started)).toEqual({ query: '?id=7' });
      }
    });

    it('is sent in no body when the transform has no value, and in none with GET', async () => {
      const withoutValue = await inBody(open, { global: [{ inputKey: 'id', inject: () => undefined }] });
      const { post } = operation('listNotes', open);
      const withGet = await start({ global: [id] }, [{ get: post } as unknown as Operation]);

      expect(await sentBy(withoutValue)).toEqual({ query: '' });
      expect(await sentBy(withGet)).toEqual({ query: '?id=7' });
    });
  });

  it('is sent in the query alone with GET, also when the properties of the body are inputs', async () => {
    const { post } = operation('listNotes');
    const { schema, warnings, ...started } = await start({ global: [id] }, [{ get: post } as unknown as Operation]);

    expect(Object.keys(schema.properties)).toEqual(['title']);
    expect(warnings).toEqual([`${filled} 'id' (listNotes: queryId)`]);
    expect(await sentBy({ schema, warnings, ...started })).toEqual({ query: '?id=7' });
  });

  it('is no property of an object when the transform has the value null', async () => {
    const started = await start({ global: [{ inputKey: 'id', inject: () => null }] }, [
      withPost('addNote', {
        parameters: [{ name: 'filter', in: 'query', schema: note }],
        requestBody: { content: { 'application/json': { schema: { ...note, additionalProperties: true } } } },
      }),
    ]);

    expect(await sentBy(started)).toEqual({ query: '' });
    expect(await sentBy(started, { filter: { title: 'a' }, body: { title: 'b' } })).toEqual({
      query: '?title=a',
      body: '{"title":"b"}',
    });
  });

  it('is left out of an object whose properties are sent as parameters when it is a list', async () => {
    const ids = { type: 'array', items: text };
    const properties = { ids, id: text, title: text };
    const itemWith = (schema: Schema) =>
      withPost('listNotes', {
        parameters: [{ name: 'filter', in: 'query', schema }],
        requestBody: { required: true, content: { 'application/json': { schema: { ...note, properties } } } },
      });
    const list = { inputKey: 'ids', inject: () => ['7', '8'] };
    const started = await start({ global: [list] }, [itemWith({ type: 'object', properties })]);
    const { ids: _ids, ...others } = properties;

    expect(started.schema.properties['filter']).toMatchObject({ properties: others });
    expect(await sentBy(started, { filter: { title: 'a' } })).toEqual({ query: '?title=a', body: '{"ids":["7","8"]}' });
    expect(await sentBy(started)).toEqual({ query: '', body: '{"ids":["7","8"]}' });

    // An object that requires the list is not sent with the other value alone
    const requiresBoth = await start({ global: [list, id] }, [
      itemWith({ type: 'object', properties, required: ['ids', 'id'] }),
    ]);
    expect(await sentBy(requiresBoth)).toEqual({ query: '', body: '{"ids":["7","8"],"id":"7"}' });
  });

  it('is left out of a parameter in the query when it is a list of lists', async () => {
    const ids = { type: 'array', items: { type: 'array', items: text } };
    const item = withPost('listNotes', {
      parameters: [{ name: 'ids', in: 'query', schema: text }],
      requestBody: { required: true, content: { 'application/json': { schema: { ...note, properties: { ids } } } } },
    });
    const started = await start({ global: [{ inputKey: 'ids', inject: () => [['7'], ['8']] }] }, [item]);

    expect(await sentBy(started)).toEqual({ query: '', body: '{"ids":[["7"],["8"]]}' });
  });

  it('is left out of a field of a form that takes no list of objects', async () => {
    const ids = { type: 'array', items: { type: 'object', properties: { role: text } } };
    const inForm = async (more: Schema, value: unknown) => {
      const schema = { type: 'object', properties: { ids, title: text }, ...more };
      const encoding = { ids: { style: 'form' } };
      const requestBody = { required: true, content: { 'application/x-www-form-urlencoded': { schema, encoding } } };
      const inHeader = { name: 'ids', in: 'header', schema: { type: 'array', items: text } };
      const { inputs, ...started } = await start({ perTool: { addNote: [{ inputKey: 'ids', inject: () => value }] } }, [
        withPost('addNote', { parameters: more['additionalProperties'] ? [] : [inHeader], requestBody }),
      ]);
      return sentBy({ inputs, ...started }, inputs.includes('body') ? { body: { title: 'a' } } : { title: 'a' });
    };

    for (const more of [{}, { additionalProperties: true }]) {
      expect(await inForm(more, [{ role: 'r' }])).toEqual({ query: '', body: 'title=a' });
      expect((await inForm(more, ['7'])).body?.split('&').sort()).toEqual(['ids=7', 'title=a']);
    }
  });

  it('is left out of a parameter when it is an object with the name of a parameter or credential beside it', async () => {
    const filter = { type: 'object', properties: { key: text, status: text, team: text } };
    const item = withPost('listNotes', {
      parameters: [
        { name: 'filter', in: 'query', schema: filter },
        { name: 'status', in: 'query', schema: text },
      ],
      requestBody: { required: true, content: { 'application/json': { schema: { ...note, properties: { filter } } } } },
      security: [{ search: [] }],
    });
    const sentWith = async (value: Schema) => {
      const started = await start({ global: [{ inputKey: 'filter', inject: () => value }] }, [item], {
        securitySchemesInInput: ['search'],
      });
      return sentBy(started, { status: 'open', search: 'k' });
    };

    expect(await sentWith({ team: '8' })).toEqual({
      query: '?team=8&status=open&key=k',
      body: '{"filter":{"team":"8"}}',
    });
    for (const name of ['status', 'key']) {
      expect(await sentWith({ [name]: '8' })).toEqual({
        query: '?status=open&key=k',
        body: `{"filter":{"${name}":"8"}}`,
      });
    }
  });

  it('is sent once beside an object in brackets, whose default cannot have the name either', async () => {
    const schema = { type: 'object', properties: { size: text, title: text }, default: { size: '1' } };
    const parameters = [
      { name: 'filter[size]', in: 'query', schema: text },
      { name: 'filter', in: 'query', required: true, style: 'deepObject', schema },
    ];
    const item = withPost('listNotes', { parameters, requestBody: undefined });
    const started = await start({ global: [{ ...id, inputKey: 'filter[size]' }] }, [item]);

    expect(await sentBy(started, { filter: { title: 'a' } })).toEqual({ query: '?filter[size]=7&filter[title]=a' });
    await expect(sentBy(started)).rejects.toThrow("sent as part of query parameter 'filter[size]'");
  });

  it('is sent once in a path, also when an object there has the name', async () => {
    const properties = { type: 'object', properties: { id: text, title: text } };
    const valueIn = async (style: string) => {
      const item = withPost('addNote', {
        parameters: [
          { name: 'id', in: 'path', required: true, style, schema: text },
          { name: 'filter', in: 'path', required: true, style: 'matrix', explode: true, schema: properties },
        ],
        requestBody: undefined,
      });
      return sentBy(await start({ global: [id] }, [item]), { filter: { title: 'a' } });
    };

    expect(await valueIn('matrix')).toEqual({ query: '', path: '/notes/;id=7/;title=a' });
    expect(await valueIn('simple')).toEqual({ query: '', path: '/notes/7/;title=a;id=7' });
  });

  it('is sent as a list in an object in brackets', async () => {
    const schema = { type: 'object', properties: { ids: { type: 'array', items: text } } };
    const parameters = [{ name: 'filter', in: 'query', style: 'deepObject', schema }];
    const list = { inputKey: 'filter[ids]', inject: () => ['7', '8'] };
    const started = await start({ global: [list] }, [withPost('listNotes', { parameters, requestBody: undefined })]);

    expect(await sentBy(started)).toEqual({ query: '?filter[ids]=7&filter[ids]=8' });
  });

  it('is left out of a parameter of the name that takes no value of its kind', async () => {
    const form = { type: 'object', properties: { id: text } };
    const inQuery = (mediaType: string, schema: Schema) => ({
      name: 'id',
      in: 'query',
      content: { [mediaType]: { schema } },
    });
    const valueIn = async (parameter: object, value: unknown) => {
      const item = withPost('addNote', { parameters: [parameter] });
      return sentBy(await start({ global: [{ ...id, inject: () => value }] }, [item]), { title: 'a' });
    };

    expect(await valueIn(inQuery('text/plain', text), ['7'])).toEqual({ query: '', body: '{"id":["7"],"title":"a"}' });
    expect(await valueIn(inQuery('application/x-www-form-urlencoded', form), '7')).toEqual({
      query: '',
      body: '{"id":"7","title":"a"}',
    });
    expect(await valueIn({ name: 'id', in: 'header', schema: text }, ['7,8'])).toEqual({
      query: '',
      body: '{"id":["7,8"],"title":"a"}',
    });
    expect(await valueIn({ name: 'id', in: 'cookie', schema: text }, { of: '7' })).toEqual({
      query: '',
      body: '{"id":{"of":"7"},"title":"a"}',
    });
  });

  it('is left out of an object a form sends as fields when it is a list', async () => {
    const author = { type: 'object', properties: { ids: { type: 'array', items: text }, title: text } };
    const schema = { type: 'object', properties: { author }, additionalProperties: true };
    const content = { 'application/x-www-form-urlencoded': { schema, encoding: { author: { style: 'form' } } } };
    const list = { inputKey: 'ids', inject: () => ['7', '8'] };
    const started = await start({ global: [list] }, [
      withPost('addNote', { parameters: [], requestBody: { content } }),
    ]);

    expect(await sentBy(started, { body: { author: { title: 'a' } } })).toEqual({ query: '', body: 'title=a' });
  });

  it('is told of when it cannot be sent as a text, or in the input of that very name', async () => {
    const inHeader = { name: 'id', in: 'header', schema: text };
    const filter = { name: 'filter', in: 'query', schema: note };
    const start7 = (parameters: object[], value: unknown) =>
      start({ global: [{ ...id, inject: () => value }] }, [withPost('addNote', { parameters })]);

    await expect(sentBy(await start7([inHeader], '7\n8'), { title: 'a' })).rejects.toThrow("'id'");
    const alone = withPost('addNote', { parameters: [inHeader, filter], requestBody: undefined });
    const started = await start({ global: [{ ...id, inject: () => ['7,8'] }] }, [alone]);
    await expect(sentBy(started)).rejects.toThrow("'id'");
  });

  it.each<[string, Schema]>([
    ['query parameter', { parameters: ['filter', 'limit'].map((name) => ({ name, in: 'query', schema: anyNames })) }],
    [
      'body property',
      {
        parameters: [],
        requestBody: {
          content: {
            'application/x-www-form-urlencoded': {
              schema: { type: 'object', properties: { filter: anyNames, limit: text } },
              encoding: { filter: { style: 'form' } },
            },
          },
        },
      },
    ],
  ])('is what the error names when it is an object with the name of another %s', async (kind, more) => {
    const entry = { inputKey: 'filter', inject: () => ({ limit: 5 }) };
    const item = withPost('listNotes', { requestBody: undefined, ...more });
    const error = await sentBy(await start({ global: [entry] }, [item])).catch((thrown: unknown) => thrown);

    expect(error).not.toBeInstanceOf(InvalidInputError);
    expect(String(error)).toContain(
      `inputTransforms: the value injected for ${kind} 'filter' cannot have a property that is sent as part of ${kind} ` +
        "'limit' (operation 'listNotes')",
    );
  });

  it.each([
    ['first', 'second'],
    ['second', 'first'],
  ])('stands in no way of a name the document has in another object, with %s before %s', async (...order) => {
    const schemas: Schema = {
      first: { type: 'object', properties: { id: text, title: text } },
      second: { type: 'object', properties: { ID: text } },
    };
    const parameters = order.map((name) => ({ name, in: 'query', schema: schemas[name] }));
    const both = [id, { inputKey: 'title', inject: () => '8' }];
    const started = await start({ global: both }, [withPost('listNotes', { parameters, requestBody: undefined })]);
    const { query } = await sentBy(started, { second: { ID: 'x' } });

    expect(query.slice(1).split('&').sort()).toEqual(['ID=x', 'id=7', 'title=8']);
  });

  it('is sent or left out by itself in each object of a form that is one input', async () => {
    const schemas: Schema = {
      first: { type: 'object', properties: { id: {} } },
      second: { type: 'object', properties: { ID: text, title: text } },
    };
    const schema = { type: 'object', properties: schemas, additionalProperties: true };
    const encoding = { first: { style: 'form' }, second: { style: 'form' } };
    const content = { 'application/x-www-form-urlencoded': { schema, encoding } };
    const sentWith = async (value: unknown) => {
      const both = [
        { ...id, inject: () => value },
        { inputKey: 'title', inject: () => '8' },
      ];
      const started = await start({ global: both }, [
        withPost('addNote', { parameters: [], requestBody: { content } }),
      ]);
      const { body } = await sentBy(started, { body: { second: { ID: 'x' }, first: {} } });
      return String(body).split('&').sort();
    };

    expect(await sentWith('7')).toEqual(['ID=x', 'id=7', 'title=8']);
    expect(await sentWith(['7'])).toEqual(['ID=x', 'title=8']);
  });

  it('is sent when another object of the query, which the call gives, cannot carry its own', async () => {
    const parameters = [
      { name: 'first', in: 'query', schema: { type: 'object', properties: { id: {} } } },
      { name: 'second', in: 'query', schema: { type: 'object', properties: { ID: text } } },
    ];
    const entries = [
      { ...id, inject: () => ['7'] },
      { inputKey: 'ID', inject: () => '8' },
    ];
    const started = await start({ global: entries }, [withPost('listNotes', { parameters, requestBody: undefined })]);

    expect((await sentBy(started, { first: {} })).query).toBe('?ID=8');
  });

  it.each<[string, Schema]>([
    ['the query', {}],
    ['a form', { style: 'form' }],
    ['cookies', { style: 'cookie' }],
  ])('is sent beside one for a name like it that the document has in another object of %s', async (place, styled) => {
    const objects = [
      { name: 'first', schema: { type: 'object', properties: { id: text } } },
      { name: 'second', schema: { type: 'object', properties: { ID: text } } },
    ];
    const formSchema = { type: 'object', properties: Object.fromEntries(objects.map((o) => [o.name, o.schema])) };
    const encoding = { first: styled, second: styled };
    const inForm = { content: { 'application/x-www-form-urlencoded': { schema: formSchema, encoding } } };
    const inParameters = objects.map((o) => ({ ...o, in: place === 'cookies' ? 'cookie' : 'query', ...styled }));
    const isForm = place === 'a form';
    const entries = [id, { inputKey: 'ID', inject: () => '8' }];
    const item = withPost('listNotes', {
      parameters: isForm ? [] : inParameters,
      requestBody: isForm ? { required: true, ...inForm } : undefined,
    });
    const { query, cookie, body } = await sentBy(await start({ global: entries }, [item]));

    expect(cookie ?? body ?? query.slice(1)).toBe(place === 'cookies' ? 'id=7; ID=8' : 'id=7&ID=8');
  });

  it.each([
    ['first', 'second'],
    ['second', 'first'],
  ])('is an object without the names a call gives in another one, with %s before %s', async (...order) => {
    const entry = { inputKey: 'first', inject: () => ({ title: 'a' }) };
    const startWith = (more: Schema = {}, others: object[] = []) => {
      const schemas: Schema = { first: { ...anyNames, default: { title: 'd' } }, second: { ...anyNames, ...more } };
      const parameters = order.map((name) => ({ name, in: 'query', required: true, schema: schemas[name] }));
      const global = [entry, ...others] as { inputKey: string; inject: () => unknown }[];
      return start({ global }, [withPost('listNotes', { parameters, requestBody: undefined })]);
    };
    const errorOf = (started: Awaited<ReturnType<typeof start>>, input: Schema) =>
      sentBy(started, input).catch((thrown: unknown) => thrown);
    const started = await startWith();
    const { query } = await sentBy(started, { second: { size: '1' } });
    const refusal = "Query parameter 'second' cannot have a property that is sent as part of query parameter 'first'";

    expect(query.slice(1).split('&').sort()).toEqual(['size=1', 'title=a']);
    const refused = await errorOf(started, { second: { TITLE: 'b' } });
    expect(refused).toBeInstanceOf(InvalidInputError);
    expect(String(refused)).toContain(`${refusal} (operation`);
    // A call that leaves the object out sends the default
    const byDefault = await errorOf(await startWith({ default: { Title: 'd' } }), {});
    expect(byDefault).toBeInstanceOf(InvalidInputError);
    expect(String(byDefault)).toContain(`${refusal}, which the document's default for it has too (operation`);

    // No call can change what the document or another transform has
    const declared = await errorOf(await startWith({ properties: { title: text } }), { second: { title: 'b' } });
    const others = [{ inputKey: 'second', inject: () => ({ TITLE: 'b' }) }];
    for (const error of [declared, await errorOf(await startWith({}, others), {})]) {
      expect(error).not.toBeInstanceOf(InvalidInputError);
      expect(String(error)).toContain('inputTransforms: the value injected for query parameter');
      expect(String(error)).not.toContain('default');
    }
  });

  it('is refused when two entries send one name in two objects', async () => {
    const schemas: Schema = { first: anyNames, second: { type: 'object', properties: { title: text } } };
    const entries = [
      { inputKey: 'first', inject: () => ({ title: 'a' }) },
      { inputKey: 'title', inject: () => 'b' },
    ];
    for (const order of [
      ['first', 'second'],
      ['second', 'first'],
    ]) {
      const parameters = order.map((name) => ({ name, in: 'query', schema: schemas[name] }));
      const item = withPost('listNotes', { parameters, requestBody: undefined });

      await expect(sentBy(await start({ global: entries }, [item]))).rejects.toThrow(
        `inputTransforms: the values injected for query parameter '${order[0]}' and query parameter '${order[1]}' are ` +
          'sent under one name',
      );
    }
  });

  it('is sent where the request can carry it when it is a number JSON has no form for', async () => {
    const inBody = { content: { 'application/json': { schema: note } } };
    const item = withPost('addNote', { parameters: [{ name: 'id', in: 'query', schema: text }], requestBody: inBody });

    expect(await sentBy(await start({ global: [{ ...id, inject: () => BigInt(7) }] }, [item]), { title: 'a' })).toEqual(
      {
        query: '?id=7',
        body: '{"title":"a"}',
      },
    );
  });

  it('is tried only in the places it is set in, and together with the others', async () => {
    // Trying values builds a request to this address
    let tries = 0;
    const { URL } = globalThis;
    class CountedUrl extends URL {
      constructor(url: string | URL, base?: string | URL) {
        super(url, base);
        if (this.origin === 'http://localhost') tries += 1;
      }
    }
    const triesBeside = async (others: number, injected = 1) => {
      const ofOthers = Array.from({ length: others }, (_, index) => ({ name: `p${index}`, in: 'query', schema: text }));
      const names = Array.from({ length: injected }, (_, index) => `id${index}`);
      const inBoth = names.flatMap((name) => ['query', 'header'].map((place) => ({ name, in: place, schema: text })));
      const item = withPost('listNotes', { parameters: [...inBoth, ...ofOthers], requestBody: undefined });
      const global = names.map((inputKey) => ({ inputKey, inject: () => '7' }));
      const started = await start({ global }, [item]);
      tries = 0;
      await sentBy(started, Object.fromEntries(ofOthers.map(({ name }) => [name, 'a'])));
      return tries;
    };

    globalThis.URL = CountedUrl;
    try {
      const alone = await triesBeside(1);

      expect(alone).toBeGreaterThan(0);
      expect(await triesBeside(30)).toBe(alone);
      expect(await triesBeside(1, 30)).toBe(alone);
    } finally {
      globalThis.URL = URL;
    }
  });

  it('is looked up once, however many inputs the tool has', () => {
    let reads = 0;
    const transform = {
      inject: () => '7',
      get inputKey() {
        reads += 1;
        return 'id';
      },
    };
    const names = Array.from({ length: 30 }, (_, index) => `p${index}`);
    const tool = {
      name: 'listNotes',
      inputSchema: { type: 'object', properties: Object.fromEntries(names.map((name) => [name, anyNames])) },
      mapper: names.map((key) => ({ inputKey: key, type: 'query', key })),
      metadata: { path: '/notes', method: 'get', adapter: { inputTransforms: [transform] } },
    } as unknown as McpOpenAPITool;
    const input = Object.fromEntries(names.map((name) => [name, { [`${name}Size`]: 'a' }]));

    for (let calls = 0; calls < 2; calls++) {
      buildRequest(tool, input, { headers: {}, query: {}, cookies: {} }, 'https://api.example.com');
    }
    expect(reads).toBe(1);
  });

  it('is told of when a parameter the document requires cannot carry it', async () => {
    const inHeader = { name: 'id', in: 'header', required: true, schema: text };
    const started = await start({ global: [{ ...id, inject: () => ({ of: ['7'] }) }] }, [
      withPost('addNote', { parameters: [inHeader] }),
    ]);

    expect(started.inputs).toEqual(['title']);
    await expect(sentBy(started, { title: 'a' })).rejects.toThrow(/^Header parameter 'id' cannot/i);
  });

  it('is sent in a path also with a slash in it, when the adapter allows these', async () => {
    const inPath = { name: 'id', in: 'path', required: true, schema: { type: 'array', items: text } };
    const item = withPost('addNote', { parameters: [inPath] });
    const list = { ...id, inject: () => ['7/8', '9'] };
    const started = await start({ global: [list] }, [item], { allowPathSlashes: true });

    expect(await sentBy(started, { title: 'a' })).toMatchObject({ path: '/notes/7%2F8,9' });
  });

  describe('in a body with more than one schema', () => {
    const inBody = (schema: Schema) =>
      start({ global: [id] }, [
        withPost('addNote', { parameters: [], requestBody: { content: { 'application/json': { schema } } } }),
      ]);
    const list = { type: 'array', items: { type: 'object', properties: { title: text } } };

    it.each<[string, Schema]>([
      ['a note or null', { anyOf: [note, { type: 'null' }] }],
      ['a note or the value null', { oneOf: [note, { enum: [null] }, { const: null }] }],
      ['a note or null in a part', { anyOf: [note, { allOf: [{ type: 'null' }] }] }],
      ['a note of the components that can be null', { nullable: true, allOf: [{ $ref: '#/components/schemas/Note' }] }],
      ['a note or a list', { oneOf: [note, list] }],
      [
        'one of two notes',
        {
          oneOf: [
            { ...note, required: ['title'] },
            { ...note, required: ['id'] },
          ],
        },
      ],
      ['one of two notes in a part', { allOf: [{ anyOf: [note, { allOf: [note] }] }] }],
    ])('is sent also when a call leaves it out: %s', async (_case, schema) => {
      const started = await inBody(schema);

      expect(started.warnings).toEqual([`${filled} 'id' (addNote: body.id)`]);
      expect(await sentBy(started, { body: { title: 'a' } })).toEqual({ query: '', body: '{"title":"a","id":"7"}' });
      expect(await sentBy(started)).toEqual({ query: '', body: '{"id":"7"}' });
    });

    const open = { type: 'object', properties: { title: text }, additionalProperties: true };
    const named = { properties: { id: text } };
    it.each<[string, Schema]>([
      ['one variant', { oneOf: [note, { type: 'object', properties: { title: text } }] }],
      ['one variant that takes any object', { anyOf: [note, {}] }],
      ['an if', { ...open, if: named }],
      ['a then', { ...open, if: {}, then: named }],
      ['an else', { ...open, if: false, else: named }],
      ['the schema of another property', { ...open, dependentSchemas: { title: named } }],
      ['the names another property requires', { ...open, dependentRequired: { team: ['id'] } }],
    ])('is sent where the call has it when only a part names it: %s', async (_case, schema) => {
      const started = await inBody(schema);

      expect(started.warnings.filter((line) => line.includes('inputTransforms:'))).toEqual([
        '[OpenAPI Adapter: notes] inputTransforms: an injected value is sent only where the call has the name, which ' +
          "some variants of the object do not have: 'id' (addNote: body.id)",
      ]);
      expect(await sentBy(started, { body: { title: 'a' } })).toEqual({ query: '', body: '{"title":"a"}' });
      expect(await sentBy(started, { body: { title: 'a', id: '1' } })).toEqual({
        query: '',
        body: '{"title":"a","id":"7"}',
      });
    });
  });

  it('names an object that takes any name, where what a call sends under the name is not sent', async () => {
    const anyName = { type: 'object', additionalProperties: true };
    const closed = { oneOf: [{ type: 'object', properties: { title: text } }] };
    const inParts = { allOf: [{ properties: { title: text } }, anyName] };
    const operations = [operation('addAny', anyName), operation('addClosed', closed), operation('addOpen', inParts)];
    const { warnings, ...started } = await start({ global: [id] }, operations);

    expect(warnings).toEqual([
      '[OpenAPI Adapter: notes] inputTransforms: in an object that takes any name, what a call sends under the name of ' +
        "an injected value is dropped or replaced: 'id' (addAny: body.id; addOpen: body.id)",
    ]);
    expect(await sentBy({ warnings, ...started }, { body: { title: 'a' } })).toEqual({
      query: '?id=7',
      body: '{"title":"a"}',
    });
  });

  it('is sent in a form that takes any name, also when it has an escape in it', async () => {
    const name = 'note%22id';
    const content = { 'application/x-www-form-urlencoded': { schema: { type: 'object', additionalProperties: true } } };
    const parameters = [{ name, in: 'query', schema: text }];
    const item = withPost('addNote', { parameters, requestBody: { content } });
    const started = await start({ global: [{ ...id, inputKey: name }] }, [item]);

    expect(await sentBy(started, { body: { [name]: '1', title: 'a' } })).toEqual({
      query: '?note%22id=7',
      body: 'title=a&note%2522id=7',
    });
  });

  it('is sent in a query that is one input and takes any name, beside a property with a name like it', async () => {
    const schema = { ...note, additionalProperties: true };
    const query = { name: 'all', in: 'querystring', content: { 'application/x-www-form-urlencoded': { schema } } };
    const parameters = [{ name: 'ID', in: 'header', schema: text }, query];
    const item = withPost('addNote', { parameters, requestBody: undefined });
    const started = await start({ global: [{ ...id, inputKey: 'ID' }] }, [item]);

    expect(await sentBy(started, { all: { ID: '1', title: 'a' } })).toEqual({ query: '?title=a&ID=7' });
  });

  it('is warned of when no input has it, in one line and cut to a hundred characters', async () => {
    const inputKey = `a\n${'x'.repeat(200)}`;
    const { warnings: ofAll } = await start({ global: [{ ...id, inputKey }] });
    const { warnings: ofTool } = await start({ generator: () => [{ ...id, inputKey }] });

    expect(ofAll).toEqual([expect.stringMatching(/ no tool has an input 'a\\nx{98}\.\.\.', so /)]);
    expect(ofTool).toEqual([expect.stringMatching(/ tool 'addNote' has no input 'a\\nx{98}\.\.\.', so /)]);
  });

  it('is not asked for as the input of a credential that the server has', async () => {
    const item = withPost('listKeys', { parameters: [], requestBody: undefined, security: [{ id: [] }] });
    const { schema } = await start(undefined, [item], { securitySchemesInInput: ['key'], staticAuth: { apiKey: 'k' } });

    expect(schema).not.toHaveProperty('required');
  });

  it('is sent in the object of a form that a call leaves out, and in a form of its own', async () => {
    const inForm = (more: Schema) => {
      const schema = { type: 'object', properties: { author: { ...note, nullable: true }, title: text }, ...more };
      const content = { 'application/x-www-form-urlencoded': { schema, encoding: { author: { style: 'form' } } } };
      return start({ global: [id] }, [withPost('addNote', { parameters: [], requestBody: { content } })]);
    };
    const open = await inForm({ additionalProperties: true });
    const withRequired = await inForm({ additionalProperties: true, required: ['title'] });

    const withInputs = await inForm({});

    expect(await sentBy(open)).toEqual({ query: '', body: 'id=7' });
    expect(await sentBy(withRequired)).toEqual({ query: '' });
    for (const started of [open, withRequired]) {
      expect(await sentBy(started, { body: { title: 'a' } })).toEqual({ query: '', body: 'title=a&id=7' });
      expect(await sentBy(started, { body: { title: 'a', author: null } })).toEqual({
        query: '',
        body: 'title=a&id=7',
      });
    }
    expect(await sentBy(withInputs)).toEqual({ query: '' });
    expect(await sentBy(withInputs, { title: 'a' })).toEqual({ query: '', body: 'id=7&title=a' });
  });

  it.each<[string, string, Schema[]]>([
    ['Key', 'api_key', []],
    ['api_key', 'api_key', []],
    ['Key', 'api_key', [{ name: 'api_key', in: 'header', schema: text }]],
    ['Key', 'filter[api_key]', []],
  ])('leaves the query to a credential that is sent under the name: %s as %s', async (scheme, name, others) => {
    const schema = { type: 'object', properties: { api_key: text, title: text } };
    const inBrackets = name.includes('[');
    const filter = { name: 'filter', in: 'query', schema, ...(inBrackets && { style: 'deepObject' }) };
    const { post: list } = withPost('listNotes', { security: [{ [scheme]: [] }], parameters: [filter, ...others] });
    const spec = {
      openapi: '3.0.3',
      info: { title: 'Notes', version: '1.0.0' },
      components: { securitySchemes: { [scheme]: { type: 'apiKey', in: 'query', name } } },
      paths: { '/listNotes': { get: { ...list, requestBody: undefined } } },
    };
    const global = [{ inputKey: name, inject: () => '7' }];
    const started = await start({ global }, [], { spec, staticAuth: { apiKey: 'k' } } as object);

    expect(await sentBy(started)).toEqual({ query: `?${name}=k` });
    expect(await sentBy(started, { filter: { title: 'a' } })).toEqual({
      query: inBrackets ? `?filter[title]=a&${name}=k` : `?title=a&${name}=k`,
    });
  });

  it('is sent in an object a call leaves out when the document takes as many properties', async () => {
    const team = { inputKey: 'team', inject: () => '8' };
    const sentWith = async (maxProperties: number) => {
      const schema = { type: 'object', properties: { id: text, team: text, title: text }, maxProperties };
      const item = withPost('addNote', {
        parameters: [{ name: 'all', in: 'query', schema }],
        requestBody: { content: { 'application/json': { schema: { ...schema, additionalProperties: true } } } },
      });
      return sentBy(await start({ global: [id, team] }, [item]));
    };

    expect(await sentWith(2)).toEqual({ query: '?id=7&team=8', body: '{"id":"7","team":"8"}' });
    expect(await sentWith(1)).toEqual({ query: '' });
  });

  it('leaves a body an object that the document only says by what it requires', async () => {
    const { schema } = await start({ global: [id] }, [operation('addNote', { required: ['id'] }, true)]);

    expect(schema.properties['body']).toMatchObject({ type: 'object' });
    expect(schema.properties['body']).not.toHaveProperty('required');
  });

  describe('in an object beside a credential', () => {
    const startSecured = (
      parameter: Schema,
      inputKey: string,
      name: string,
      options: object = {},
      others: Schema[] = [],
    ) => {
      const place = parameter['in'];
      const parameters = [parameter, ...others];
      const { post: list } = withPost('listNotes', { security: [{ Key: [] }], parameters });
      const spec = {
        openapi: '3.0.3',
        info: { title: 'Notes', version: '1.0.0' },
        components: { securitySchemes: { Key: { type: 'apiKey', in: place, name } } },
        paths: { '/listNotes': { get: { ...list, requestBody: undefined } } },
      };
      const global = [{ inputKey, inject: () => '7' }];
      return start({ global }, [], { spec, staticAuth: { apiKey: 'k' }, ...options } as object);
    };
    const all = (property: string, more: Schema = { in: 'query' }): Schema => ({
      name: 'all',
      schema: { type: 'object', properties: { [property]: text, title: text } },
      ...more,
    });
    const notFilled =
      '[OpenAPI Adapter: notes] inputTransforms: an injected value is NOT filled in an object where its name is, or ' +
      'can be read as, that of a credential the request can have beside it:';

    it.each(['api_key', 'api.key', 'API_KEY', 'api_key[]'])('is left out of the query as %s', async (name) => {
      const started = await startSecured(all(name), name, 'api_key');

      expect(started.warnings).toEqual([`${notFilled} '${name}' (listNotes: all.${name})`]);
      expect(await sentBy(started)).toEqual({ query: '?api_key=k' });
      expect(await sentBy(started, { all: { title: 'a' } })).toEqual({ query: '?title=a&api_key=k' });
    });

    it('is left out of the cookies, and of an object whose names are in brackets', async () => {
      const inCookies = all('api.key', { in: 'cookie', style: 'cookie', explode: true });
      const cookies = await startSecured(inCookies, 'api.key', 'api_key');
      const inBrackets = await startSecured(all('Key', { in: 'query', style: 'deepObject' }), 'all[Key]', 'all[key]');

      expect(await sentBy(cookies, { all: { title: 'a' } })).toEqual({ query: '', cookie: 'title=a; api_key=k' });
      expect(await sentBy(inBrackets, { all: { title: 'a' } })).toEqual({ query: '?all[title]=a&all[key]=k' });
    });

    it('is left out of brackets after the name of the credential, which the object cannot be sent beside', async () => {
      const inBrackets = all('size', { in: 'query', style: 'deepObject' });
      const started = await startSecured(inBrackets, 'all[size]', 'All');

      expect(started.warnings).toEqual([`${notFilled} 'all[size]' (listNotes: all.size)`]);
      expect(await sentBy(started)).toEqual({ query: '?All=k' });
      await expect(sentBy(started, { all: { title: 'a' } })).rejects.toThrow(
        "Query parameter 'all' cannot have a property that is sent as part of query parameter 'All'",
      );
    });

    it('fails the call in an object that is injected as a whole under the name of the credential', async () => {
      const inBrackets = all('size', { in: 'query', style: 'deepObject' });
      const whole = { global: [{ inputKey: 'all', inject: () => ({ size: '7' }) }] };
      const startBeside = (name: string) => startSecured(inBrackets, 'all', name, { inputTransforms: whole });
      const [started, other] = [await startBeside('All'), await startBeside('Key')];

      expect(started.warnings).toEqual([
        '[OpenAPI Adapter: notes] inputTransforms: a call with an injected object fails where a name in it can be ' +
          "read as that of a credential the request can have beside it: 'all' (listNotes: all)",
      ]);
      await expect(sentBy(started)).rejects.toThrow(
        "the value injected for query parameter 'all' cannot have a property",
      );
      expect(other.warnings).toEqual([]);
      expect(await sentBy(other)).toEqual({ query: '?all[size]=7&Key=k' });
    });

    it('is left out of such an object that shares its name, unless the document requires it', async () => {
      const whole = { global: [{ inputKey: 'all', inject: () => ({ size: '7' }) }] };
      const startWith = (required: boolean) => {
        const inBrackets = all('size', { in: 'query', style: 'deepObject', required });
        const inCookies = all('size', { in: 'cookie', style: 'cookie', explode: true });
        return startSecured(inBrackets, 'all', 'All', { inputTransforms: whole }, [inCookies]);
      };
      const [optional, required] = [await startWith(false), await startWith(true)];
      const isAboutFailing = (line: string) => line.includes('a call with an injected object fails');

      expect(optional.warnings.filter(isAboutFailing)).toEqual([]);
      expect(await sentBy(optional)).toEqual({ query: '?All=k', cookie: 'size=7' });
      expect(required.warnings.filter(isAboutFailing)).toEqual([
        expect.stringMatching(/: 'all' \(listNotes: queryAll\)$/),
      ]);
      await expect(sentBy(required)).rejects.toThrow("the value injected for query parameter 'all'");
    });

    it('fails the call beside one that only its resolver names, and the error names the transforms', async () => {
      const securityResolver = async () => ({ apiKey: 'k', cookies: { session: 's' } });
      const inCookies = all('Session', { in: 'cookie', style: 'cookie', explode: true });
      const started = await startSecured(inCookies, 'Session', 'api_key', { securityResolver });
      const error = await sentBy(started).catch((reason: unknown) => reason);

      expect(error).toMatchObject({
        message:
          "inputTransforms: the value injected for cookie parameter 'all' cannot have a property 'Session', which is " +
          "sent as part of cookie parameter 'session' (operation 'listNotes')",
      });
      expect(error).not.toBeInstanceOf(InvalidInputError);
    });
  });

  describe('that is the input of a security scheme', () => {
    const options = { securitySchemesInInput: ['id'] };
    const inQuery = { name: 'id', in: 'query', schema: text };
    const inPath = { name: 'id', in: 'path', required: true, schema: text };
    const bodyOf = (schema: Schema, required = true) => ({
      requestBody: { required, content: { 'application/json': { schema } } },
    });
    const required = { ...note, required: ['id'] };
    const notSent =
      '[OpenAPI Adapter: notes] inputTransforms: the value injected for a credential is not sent in a parameter or ' +
      'body field of its name';
    const itemOf = (more: Schema): Operation => withPost('copy', { security: [{ id: [] }], ...more });

    it.each<[string, Schema, string, string, object, object]>([
      [
        'the path',
        { parameters: [inPath], ...bodyOf(note) },
        'pathId',
        'bodyId',
        { pathId: '1', title: 'a' },
        { path: '/notes/1', body: '{"title":"a"}' },
      ],
      [
        'an input of the body',
        { parameters: [inQuery], ...bodyOf(required) },
        'bodyId',
        'queryId',
        { bodyId: '1' },
        { body: '{"id":"1"}' },
      ],
      [
        'an input of a body that can be left out',
        { parameters: [inQuery], ...bodyOf(required, false) },
        'bodyId',
        'queryId',
        { bodyId: '1' },
        { body: '{"id":"1"}' },
      ],
      [
        'a body that is one input',
        { parameters: [], ...bodyOf({ ...required, additionalProperties: true }) },
        'body.id',
        '',
        { body: { id: '1' } },
        { body: '{"id":"1"}' },
      ],
      [
        'one schema of a body',
        { parameters: [], ...bodyOf({ anyOf: [{ type: 'object', properties: { title: text } }, required] }) },
        'body.id',
        '',
        { body: { id: '1' } },
        { body: '{"id":"1"}' },
      ],
      [
        'an object in the query',
        { parameters: [{ name: 'filter', in: 'query', schema: required }], requestBody: undefined },
        'filter.id',
        '',
        { filter: { id: '1' } },
        { query: '?id=1' },
      ],
    ])(
      'is sent there alone, and stays an argument of the call in %s',
      async (_place, more, place, other, input, sent) => {
        const started = await start({ global: [id] }, [itemOf(more)], options);
        const lines = started.warnings.filter((line) => line.startsWith(notSent));

        expect(await sentBy(started, input)).toEqual({ query: '', key: '7', ...sent });
        expect(lines).toEqual([
          ...(other ? [expect.stringMatching(/, which the tool does not list; .*: 'id' \(copy: \w+\)$/)] : []),
          `${notSent} that the document requires or can require, which the call sets; fill one with a perTool or ` +
            'generator transform for its own input, and a property of a body that is one input with bodyMapper: ' +
            `'id' (copy: ${place})`,
        ]);
        expect(lines.join()).toContain(`'id' (copy: ${other || place})`);
        expect(started.inputs).not.toContain(other);
      },
    );

    it('is sent there alone beside a transform for the input that stays an argument', async () => {
      const perTool = { copy: [{ inputKey: 'pathId', inject: () => '8' }] };
      const item = itemOf({ parameters: [inPath], ...bodyOf(note) });
      const started = await start({ global: [id], perTool }, [item], options);

      const sent = { query: '', path: '/notes/8', key: '7', body: '{"title":"a"}' };

      expect(started.inputs).toEqual(['title']);
      expect(await sentBy(started, { title: 'a' })).toEqual(sent);
    });

    it.each([true, false])(
      'is sent once for a parameter that is the credential itself: required %s',
      async (required) => {
        const parameters = [{ name: 'x-key', in: 'header', required, schema: text }];
        const started = await start({ global: [id] }, [itemOf({ parameters, requestBody: undefined })], options);

        expect(started.inputs).toEqual([]);
        expect(await sentBy(started)).toEqual({ query: '', key: '7' });
      },
    );
  });

  describe('that is the input of a security scheme in another tool', () => {
    const options = { securitySchemesInInput: ['id'] };
    const withKey = withPost('listKeys', { parameters: [], requestBody: undefined, security: [{ id: [] }] });
    const linesOf = (warnings: string[]) => warnings.filter((line) => line.includes('inputTransforms:'));

    it('is sent in the one input of the name', async () => {
      const content = { 'application/json': { schema: { type: 'object', additionalProperties: true } } };
      const inQuery = withPost('getNote', { requestBody: { content } });
      const started = await start({ global: [id] }, [inQuery, withKey], options);

      expect(linesOf(started.warnings)).toEqual([]);
      expect(await sentBy(started)).toEqual({ query: '?id=7' });
    });

    const stays =
      '[OpenAPI Adapter: notes] inputTransforms: the value injected for a credential of another tool is not sent here, ' +
      'where the name stays an argument of the call; fill it with a perTool or generator transform:';
    const required = { ...note, required: ['id'] };

    it.each<[string, Schema, string, object, string]>([
      ['inputs', required, 'queryId, bodyId', { queryId: '1', bodyId: '2' }, '{"id":"2"}'],
      ['one input', { ...required, additionalProperties: true }, 'body.id', { body: { id: '2' } }, '{"id":"2"}'],
    ])('stays an argument of the call in a body that is %s', async (_kind, schema, places, input, body) => {
      const item = operation('addNote', schema, true);
      if (places === 'body.id') item.post.parameters = [];
      const { schema: listed } = await start(undefined, [item]);
      const started = await start({ global: [id] }, [item, withKey], options);

      expect(started.schema).toEqual(listed);
      expect(linesOf(started.warnings)).toEqual([`${stays} 'id' (addNote: ${places})`]);
      expect(await sentBy(started, input)).toEqual({ query: places === 'body.id' ? '' : '?id=1', body });
      await expect(sentBy(started)).rejects.toThrow('addNote');
    });

    it('stays an argument of the call in an object of the query, beside inputs that stay one', async () => {
      const parameters = [
        { name: 'id', in: 'query', schema: text },
        { name: 'filter', in: 'query', schema: note },
      ];
      const { schema, warnings } = await start(
        { global: [id] },
        [withPost('getNotes', { parameters }), withKey],
        options,
      );

      expect(schema.properties['filter']).toMatchObject({ properties: note.properties });
      expect(linesOf(warnings)).toEqual([`${stays} 'id' (getNotes: queryId, bodyId, filter.id)`]);
    });

    it('is the one the server sends in the query, also when a call has the name in an object there', async () => {
      const parameters = [
        { name: 'id', in: 'query', schema: text },
        { name: 'filter', in: 'query', schema: note },
      ];
      const body = { content: { 'application/json': { schema: { ...note, additionalProperties: true } } } };
      const item = withPost('getNotes', { parameters, requestBody: body });
      const started = await start({ global: [id] }, [item, withKey], options);
      const input = { filter: { id: '1', title: 'a' }, body: { id: '2' } };

      expect(await sentBy(started, input)).toEqual({ query: '?id=7&title=a', body: '{"id":"2"}' });
      expect(linesOf(started.warnings)).toEqual([`${stays} 'id' (getNotes: body.id)`]);
    });

    it('is sent in the input the entry names, and in no property of that name', async () => {
      const properties = { queryId: text, title: text };
      const parameters = [
        { name: 'id', in: 'query', schema: text },
        { name: 'filter', in: 'query', schema: { type: 'object', properties } },
      ];
      const other = withPost('listKeys', { parameters: [], requestBody: undefined, security: [{ queryId: [] }] });
      const started = await start(
        { global: [{ ...id, inputKey: 'queryId' }] },
        [withPost('getNotes', { ...operation('getNotes').post, parameters }), other],
        { securitySchemesInInput: ['queryId'] },
      );
      const input = { filter: { queryId: '1', id: '2', title: 'a' } };

      expect(await sentBy(started, input)).toEqual({ query: '?id=7&queryId=1&title=a' });
      expect(linesOf(started.warnings)).toEqual([`${stays} 'queryId' (getNotes: filter.queryId)`]);
    });

    it('is sent where a transform for the tool says so', async () => {
      const perTool = { addNote: [{ inputKey: 'id', inject: () => '8' }] };
      const started = await start({ global: [id], perTool }, [operation('addNote'), withKey], options);

      expect(linesOf(started.warnings)).toEqual([`${filled} 'id' (addNote: queryId, bodyId)`]);
      expect(await sentBy(started, { title: 'a' })).toEqual({ query: '?id=8', body: '{"id":"8","title":"a"}' });
    });
  });
});
