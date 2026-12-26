/**
 * An injected value fills every parameter and top-level body field of its name: with `id` in the query and in the body,
 * the tool has the inputs `queryId` and `bodyId`.
 */
import type { McpOpenAPITool } from 'mcp-from-openapi';

import { FrontMcpToolTokens } from '@frontmcp/sdk';

import OpenapiAdapter from '../openapi.adapter';
import type { OpenApiAdapterOptions } from '../openapi.types';
import { buildRequest } from '../openapi.utils';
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
          return [parameters.some((parameter) => parameter.in === 'path') ? '/notes/{id}' : `/${operationId}`, item];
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

/** The query of the request that a call of the first tool sends, and its body, the key and the path of a note if it has. */
async function sentBy({ run }: Awaited<ReturnType<typeof start>>, input: object = {}) {
  const fetched = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}));
  await run(input, { context: { authInfo: {} } });
  const [[url, request]] = fetched.mock.calls;
  fetched.mockRestore();
  const { pathname, search } = new URL(String(url));
  const key = new Headers(request?.headers).get('x-key');
  return {
    query: decodeURIComponent(search),
    ...(pathname.startsWith('/notes/') && { path: pathname }),
    ...(key !== null && { key }),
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

  it('fills a field that the body only lists in required', async () => {
    const schema = { type: 'object', required: ['id', 'title'], properties: { title: text } };
    const withoutTransform = await start(undefined, [operation('addNote', schema, true)]);
    const started = await start({ global: [id] }, [operation('addNote', schema, true)]);

    expect(withoutTransform.inputs.sort()).toEqual(['bodyId', 'queryId', 'title']);
    expect(started.inputs).toEqual(['title']);
    expect(await sentBy(started, { title: 'a' })).toEqual({ query: '?id=7', body: '{"id":"7","title":"a"}' });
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

  it('is sent for a tool whose input schema another option changes', async () => {
    const schemaTransforms: OpenApiAdapterOptions['schemaTransforms'] = {
      input: { global: (schema) => ({ ...schema, description: 'A note' }) },
    };
    const operations = [withPost('addNote', { parameters: [] })];
    const tool = await start({ global: [id] }, operations, { schemaTransforms });

    expect(tool.schema).toMatchObject({ description: 'A note' });
    expect(await sentBy(tool, { title: 'a' })).toEqual({ query: '', body: '{"id":"7","title":"a"}' });
  });

  describe('for a whole object of the query', () => {
    const objectOf = (name: string) => ({ name, in: 'query', schema: { type: 'object', additionalProperties: true } });
    const limit = { name: 'limit', in: 'query', schema: { ...text, default: '9' } };
    const parameters = [objectOf('filter'), limit, objectOf('page')];
    const startWith = (
      value: object,
      more: Schema = {},
      options: Schema = {},
      others: { inputKey: string; inject: () => unknown }[] = [],
    ) =>
      start(
        { global: [{ inputKey: 'filter', inject: () => value }, ...others] },
        [withPost('listNotes', { parameters, requestBody: undefined, ...more })],
        options,
      );

    it('is sent as it is, also with the name of a parameter that the call leaves out', async () => {
      const started = await startWith({ status: 'open', limit: 5 });

      expect(started.inputs).toEqual(['limit', 'page']);
      expect(await sentBy(started, { page: { size: '2' } })).toEqual({ query: '?status=open&limit=5&size=2' });
    });

    it('is the only one that sends its names', async () => {
      const started = await startWith({ limit: 5 });

      const refusalOf = (input: Schema) => sentBy(started, input).then(() => 'none', String);

      expect(await refusalOf({ limit: '7' })).toContain(
        "Query parameter 'limit' of operation 'listNotes' cannot be set in a call, because the server sends it: leave " +
          "out the input 'limit'",
      );
      expect(await refusalOf({ page: { LIMIT: '7' } })).toContain(
        "Query parameter 'page' of operation 'listNotes' cannot have the property 'LIMIT', because the server sends " +
          'it: leave it out',
      );
      const long = `limit\n[${'0'.repeat(200)}]`;
      expect(await refusalOf({ page: { [long]: '7' } })).toMatch(/property 'limit\\n\[0{93}\.\.\.', because/);
    });

    it.each([
      ['a default', limit, {}, undefined],
      // A default is among the arguments of a call that doesn't give the parameter
      ['a default', limit, { limit: '9' }, 'limit'],
      ['a default', { ...limit, required: true }, {}, 'limit'],
      ['a value', { ...limit, required: true }, { limit: '7' }, 'limit'],
      [
        'a property',
        { ...objectOf('page'), schema: { type: 'object', properties: { limit: text }, required: ['limit'] } },
        { page: { limit: '7' } },
        'page.limit',
      ],
      [
        'a default for an object',
        { ...objectOf('page'), required: true, schema: { ...objectOf('page').schema, default: { limit: '7' } } },
        {},
        'page.limit',
      ],
    ])('is sent without %s the document has or requires beside it: %#', async (_case, parameter, input, left) => {
      const logger = createMockLogger();
      const operationId = `list${JSON.stringify([parameter, input]).replace(/\W/g, '')}`;
      const more = { operationId, parameters: [objectOf('filter'), parameter] };
      const started = await startWith({ limit: 5 }, more, { logger });
      logger.warn.mockClear();

      for (let calls = 0; calls < 2; calls++) {
        expect((await sentBy(started, input)).query === '?limit=5').toBe(true);
      }
      expect(logger.warn.mock.calls.flat().filter((line) => String(line).includes('left out'))).toEqual(
        left === undefined
          ? []
          : [expect.stringMatching(`'${left}' .query. of .*: the value is left out, because the object injected for`)],
      );
    });

    it('is sent beside an entry for the parameter of its name', async () => {
      const others = [{ inputKey: 'limit', inject: () => undefined }];

      for (const required of [false, true]) {
        const more = { parameters: [objectOf('filter'), { ...limit, required }, objectOf('page')] };
        const started = await startWith({ limit: 5 }, more, {}, others);
        const without = await startWith({ size: 5 }, more, {}, others);

        expect(started.inputs).toEqual(['page']);
        expect(await sentBy(started)).toEqual({ query: '?limit=5' });
        // Another object doesn't send the name
        expect(await sentBy(without).then(({ query }) => query, String)).toContain(required ? 'is missing' : '?size=5');
      }
    });

    it('does not stand for a parameter of its name in another place', async () => {
      const inPath = { name: 'id', in: 'path', required: true, schema: text };
      const others = [{ inputKey: 'id', inject: () => undefined }];
      const started = await startWith({ id: 5 }, { parameters: [objectOf('filter'), inPath] }, {}, others);

      await expect(sentBy(started)).rejects.toThrow("Required path parameter 'id'");
    });

    it('is sent without the name of a credential of the operation, and with every other name', async () => {
      const sent = await startWith(
        { key: 'a', 'key.name': 'b', size: 5 },
        { security: [{ search: [] }] },
        { staticAuth: { apiKey: 'k' } },
      );

      expect(await sentBy(sent)).toEqual({ query: '?key.name=b&size=5&key=k' });
    });

    it('is named in the message with the one of two objects that has the name', async () => {
      const logger = createMockLogger();
      const page = {
        name: 'page',
        in: 'query',
        schema: { type: 'object', properties: { size: text }, required: ['size'] },
      };
      const parameters = [objectOf('filter'), objectOf('sort'), page];
      const others = [{ inputKey: 'sort', inject: () => ({ size: 5 }) }];
      const more = { operationId: 'listTwoObjects', parameters };
      const started = await startWith({ status: 'open' }, more, { logger }, others);
      logger.warn.mockClear();

      expect(await sentBy(started, { page: { size: '7' } })).toEqual({ query: '?status=open&size=5' });
      expect(logger.warn.mock.calls.flat()).toEqual([
        expect.stringContaining("the value is left out, because the object injected for 'sort' has it"),
      ]);
    });

    it('has one warning for each input and adapter, in one line', async () => {
      const properties = { 'a\nb': text, limit: text };
      const anyOf = [{ required: ['a\nb'] }, { required: ['limit'] }];
      const page = { name: 'page', in: 'query', schema: { type: 'object', properties, anyOf } };
      const more = { operationId: 'listLeftOut', parameters: [objectOf('filter'), page] };
      const warningsOf = async (name: string) => {
        const logger = createMockLogger();
        const started = await startWith({ 'a\nb': 5, limit: 5 }, more, { name, logger });
        logger.warn.mockClear();
        await sentBy(started, { page: { 'a\nb': '7' } });
        await sentBy(started, { page: { limit: '7' } });
        return logger.warn.mock.calls.flat();
      };

      expect(await warningsOf('notes')).toEqual([expect.stringMatching(/^\[.*: notes\] 'page\.a\\nb' \(query\) of /)]);
      expect(await warningsOf('others')).toEqual([
        expect.stringMatching(/^\[.*: others\] 'page\.a\\nb' \(query\) of /),
      ]);
      expect(await warningsOf('notes')).toEqual([]);
    });
  });

  it('leaves an object that another transform fills as that one gives it', async () => {
    const body = { inputKey: 'body', inject: () => ({ title: 'a' }) };
    const started = await start({ global: [body, id] }, [
      operation('addNote', { ...note, additionalProperties: true }),
    ]);

    expect(await sentBy(started)).toEqual({ query: '?id=7', body: '{"title":"a"}' });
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
      const item = withPost('listNotes', { parameters, requestBody: undefined });
      const started = await start({ global: [id] }, [item]);

      expect(await sentBy(started, { second: { title: 't' } })).toEqual({ query: '?id=7&title=t' });
      expect(await sentBy(started)).toEqual({ query: '?title=d&id=7' });

      // The document requires the title, so the object can't be sent without its default
      const required = { ...parameters[0], schema: { ...parameters[0].schema, required: ['title'] } };
      const more = { operationId: 'listAll', parameters: [required, parameters[1]], requestBody: undefined };
      const { query } = await sentBy(await start({ global: [id] }, [withPost('listNotes', more)]), {
        second: { title: 't' },
      });
      expect(new URLSearchParams(query).getAll('id')).toEqual(['7']);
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
      // The object is left out when its default has the name of a parameter of the call, or a list
      for (const byDefault of [{ id: '1' }, { team: ['2'] }]) {
        const started = await inList([title], byDefault);

        expect(await sentBy(started)).toEqual({ query: '' });
        expect(await sentBy(started, { id: '3' })).toEqual({ query: '?id=3' });
        expect(await sentBy(started, { filter: { team: '2' } })).toEqual({ query: '?team=2&title=8' });
      }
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
    const logger = createMockLogger();
    const operations = [
      withPost('addNote', {
        parameters: [{ name: 'filter', in: 'query', schema: note }],
        requestBody: { content: { 'application/json': { schema: { ...note, additionalProperties: true } } } },
      }),
    ];
    const started = await start({ global: [{ inputKey: 'id', inject: () => null }] }, operations, { logger });
    logger.warn.mockClear();

    expect(await sentBy(started)).toEqual({ query: '' });
    expect(await sentBy(started, { filter: { title: 'a' }, body: { title: 'b' } })).toEqual({
      query: '?title=a',
      body: '{"title":"b"}',
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('is left out of a header, a path and a cookie when it is a list, which they do not take', async () => {
    const parameters = ['query', 'header', 'cookie'].map((place) => ({ name: 'ids', in: place, schema: text }));
    const item = withPost('listNotes', { parameters, requestBody: undefined });
    const started = await start({ global: [{ inputKey: 'ids', inject: () => ['7', '8'] }] }, [item]);

    expect(await sentBy(started)).toEqual({ query: '?ids=7&ids=8' });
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

  it('is left out of a header or a body that cannot carry it, unless the document requires it there', async () => {
    const valueIn = async (more: Schema, value: unknown) => {
      const inHeader = { name: 'id', in: 'header', schema: text, ...more };
      const item = withPost('addNote', { parameters: [inHeader, { name: 'id', in: 'query', schema: text }] });
      return sentBy(await start({ global: [{ ...id, inject: () => value }] }, [item]), { title: 'a' });
    };

    expect(await valueIn({}, '7\n8')).toEqual({ query: '?id=7\n8', body: '{"id":"7\\n8","title":"a"}' });
    expect(await valueIn({}, BigInt(7))).toEqual({ query: '?id=7', body: '{"title":"a"}' });
    await expect(valueIn({ required: true }, '7\n8')).rejects.toThrow("'id'");
    await expect(valueIn({ required: true }, ['7'])).rejects.toThrow("header parameter 'id' cannot be an array");
  });

  it('leaves its default to a parameter the document requires, where it is a list or missing', async () => {
    const ids = { type: 'array', items: text };
    const parameters = [
      { name: 'id', in: 'header', required: true, schema: { ...text, default: '1' } },
      { name: 'id', in: 'query', schema: ids },
    ];
    const headers = jest.fn();
    for (const value of [['7', '8'], undefined, null, '7']) {
      const item = withPost('listNotes', { parameters, requestBody: undefined });
      const { run } = await start({ global: [{ ...id, inject: () => value }] }, [item], {
        headersMapper: (_context: unknown, sent: Headers) => {
          headers(sent.get('id'));
          return sent;
        },
      } as never);
      await sentBy({ run } as never);
    }

    expect(headers.mock.calls).toEqual([['1'], ['1'], ['1'], ['7']]);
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
      inputSchema: { type: 'object', properties: Object.fromEntries(names.map((name) => [name, { type: 'object' }])) },
      mapper: names.map((key) => ({ inputKey: key, type: 'query', key })),
      metadata: { path: '/notes', method: 'get', adapter: { inputTransforms: [transform] } },
    } as unknown as McpOpenAPITool;
    const input = Object.fromEntries(names.map((name) => [name, { [`${name}Size`]: 'a' }]));

    for (let calls = 0; calls < 2; calls++) {
      buildRequest(tool, input, { headers: {}, query: {}, cookies: {} }, 'https://api.example.com');
    }
    expect(reads).toBe(1);
  });

  it('is tried only in the places it is set in', async () => {
    // Trying a value builds a request to this address
    let tries = 0;
    const { URL } = globalThis;
    class CountedUrl extends URL {
      constructor(url: string | URL, base?: string | URL) {
        super(url, base);
        if (this.origin === 'http://localhost') tries += 1;
      }
    }
    const triesBeside = async (others: number) => {
      const ofOthers = Array.from({ length: others }, (_, index) => ({ name: `p${index}`, in: 'query', schema: text }));
      const inBoth = ['query', 'header'].map((place) => ({ name: 'id', in: place, schema: text }));
      const item = withPost('listNotes', { parameters: [...inBoth, ...ofOthers], requestBody: undefined });
      const started = await start({ global: [id] }, [item]);
      tries = 0;
      await sentBy(started, Object.fromEntries(ofOthers.map(({ name }) => [name, 'a'])));
      return tries;
    };

    globalThis.URL = CountedUrl;
    try {
      const alone = await triesBeside(1);

      expect(alone).toBeGreaterThan(0);
      expect(await triesBeside(30)).toBe(alone);
    } finally {
      globalThis.URL = URL;
    }
  });

  it('is named in one warning, without the value, when it is left out', async () => {
    const logger = createMockLogger();
    // What a call sends as `filter.id` is dropped, and nothing is meant to be there
    const filter = { name: 'filter', in: 'query', schema: { type: 'object', additionalProperties: true } };
    const parameters = [...['header', 'query'].map((place) => ({ name: 'id', in: place, schema: text })), filter];
    const adapterOf = async () => {
      const item = withPost('addText', { parameters });
      const started = await start({ global: [{ ...id, inject: () => '7\n8' }] }, [item], { logger });
      logger.warn.mockClear();
      return started;
    };

    await sentBy(await adapterOf(), { title: 'a' });
    expect(logger.warn.mock.calls).toEqual([
      [
        "[OpenAPI Adapter: notes] 'headerId' (header) of 'addText': the injected text is left out, " +
          'because the request cannot carry it there',
      ],
    ]);
    await sentBy(await adapterOf(), { title: 'a' });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('is sent as it is in a parameter that is JSON, and in the input of that very name', async () => {
    const lists = { type: 'array', items: { type: 'array', items: text } };
    const inJson = { name: 'ids', in: 'query', content: { 'application/json': { schema: lists } } };
    const body = { content: { 'application/json': { schema: { ...note, properties: { ids: lists } } } } };
    const global = [{ inputKey: 'ids', inject: () => [['7'], ['8']] }];
    const both = withPost('listNotes', { parameters: [inJson], requestBody: { required: true, ...body } });
    const filter = { name: 'filter', in: 'query', schema: { type: 'object', properties: { ids: lists } } };
    const inHeader = { parameters: [{ name: 'ids', in: 'header', schema: text }, filter], requestBody: undefined };

    expect(await sentBy(await start({ global }, [both]))).toEqual({
      query: '?ids=[["7"],["8"]]',
      body: '{"ids":[["7"],["8"]]}',
    });
    await expect(sentBy(await start({ global }, [withPost('listNotes', inHeader)]))).rejects.toThrow('array');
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

  it('is warned of when no input has it, in one line and cut to a hundred characters', async () => {
    const inputKey = `a\n${'x'.repeat(200)}`;
    const { warnings: ofAll } = await start({ global: [{ ...id, inputKey }] });
    const { warnings: ofTool } = await start({ generator: () => [{ ...id, inputKey }] });

    expect(ofAll).toEqual([expect.stringMatching(/ no tool has an input 'a\\nx{98}\.\.\.', so /)]);
    expect(ofTool).toEqual([expect.stringMatching(/ tool 'addNote' has no input 'a\\nx{98}\.\.\.', so /)]);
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

  it('is missing in a call when the document requires it, also with a default', async () => {
    const parameters = [{ name: 'id', in: 'query', required: true, schema: { ...text, default: '9' } }];
    const started = await start({ global: [{ inputKey: 'id', inject: () => undefined }] }, [
      withPost('listNotes', { parameters, requestBody: undefined }),
    ]);

    await expect(sentBy(started)).rejects.toThrow("Required query parameter 'id' (input: 'id') is missing");
  });

  it('is not asked for as the input of a credential that the server has', async () => {
    const item = withPost('listKeys', { parameters: [], requestBody: undefined, security: [{ id: [] }] });
    const { schema } = await start(undefined, [item], { securitySchemesInInput: ['key'], staticAuth: { apiKey: 'k' } });

    expect(schema).not.toHaveProperty('required');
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

      expect(started.inputs).toEqual(['title']);
      expect(await sentBy(started)).toEqual({ query: '', path: '/notes/8', key: '7' });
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

describe('a property of an object in the query that the document requires', () => {
  it('is named once at startup when it has nearly the name of a credential', async () => {
    const list = (operationId: string, names: string[], more: Schema = {}) => {
      const properties = Object.fromEntries(['KEY', 'key', 'size'].map((name) => [name, text]));
      const filter = { name: 'filter', in: 'query', schema: { type: 'object', properties, required: names }, ...more };
      return withPost(operationId, { parameters: [filter], requestBody: undefined, security: [{ search: [] }] });
    };
    const operations = [
      list('listNotes', ['KEY', 'size']),
      list('listOthers', ['key', 'size']),
      list('listAll', []),
      list('listInBrackets', ['KEY'], { style: 'deepObject' }),
      list('listInOneText', ['KEY'], { style: 'form', explode: false }),
    ];
    const { warnings } = await start(undefined, operations, { staticAuth: { apiKey: 'k' } });

    expect(warnings).toEqual([
      '[OpenAPI Adapter: notes] a property that the document requires in the query has nearly the name of a query ' +
        "credential of the operation, and is sent as the call gives it: 'filter.KEY' (listNotes)",
    ]);
  });
});
