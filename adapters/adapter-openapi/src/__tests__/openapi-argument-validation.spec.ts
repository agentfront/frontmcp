/**
 * An OpenAPI tool checks its arguments against the spec before it sends a request (#767). The SDK
 * passes the arguments of a tool with a raw JSON Schema through unchecked, so up to 1.9.1
 * `listTickets({ status: 'bogus' })` sent `?status=bogus`.
 */
import 'reflect-metadata';

import type { OAS30 } from 'openapi-spec';

import type { CallToolResult } from '@frontmcp/protocol';
import { App, FrontMcpInstance, LogLevel, type DirectMcpServer } from '@frontmcp/sdk';

import OpenapiAdapter from '../openapi.adapter';
import { checkValue, compileSchemaCheck } from '../openapi.schema-check';
import type { JsonSchemaType } from '../openapi.types';
import { createMockLogger } from './fixtures';

const spec: OAS30.OpenAPIObject = {
  openapi: '3.0.0',
  info: { title: 'Desk', version: '1.0.0' },
  servers: [{ url: 'https://api.example.com' }],
  paths: {
    '/tickets': {
      get: {
        operationId: 'listTickets',
        parameters: [{ name: 'status', in: 'query', schema: { type: 'string', enum: ['open', 'closed'] } }],
        responses: { '200': { description: 'ok' } },
      },
      post: {
        operationId: 'createPet',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                oneOf: [
                  { type: 'object', properties: { name: { type: 'string' }, meows: { type: 'boolean' } } },
                  { type: 'object', properties: { name: { type: 'string' }, barks: { type: 'boolean' } } },
                ],
              },
            },
          },
        },
        responses: { '200': { description: 'ok' } },
      },
    },
    '/tickets/search': {
      get: {
        operationId: 'searchTickets',
        parameters: [
          {
            name: 'filter',
            in: 'query',
            style: 'deepObject',
            schema: { type: 'object', additionalProperties: { type: 'number' } },
          },
        ],
        responses: { '200': { description: 'ok' } },
      },
    },
    '/tickets/export': {
      get: {
        operationId: 'exportTickets',
        parameters: [
          {
            name: 'format',
            in: 'query',
            required: true,
            schema: { type: 'string', enum: ['csv', 'json'], default: 'csv' },
          },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 20 } },
        ],
        responses: { '200': { description: 'ok' } },
      },
    },
    '/tickets/labels': {
      get: {
        operationId: 'listLabels',
        parameters: [
          {
            name: 'ids',
            in: 'query',
            explode: false,
            schema: { type: 'array', items: { anyOf: [{ type: 'integer' }, { type: 'string', maxLength: 9 }] } },
          },
        ],
        responses: { '200': { description: 'ok' } },
      },
    },
    '/tickets/{ticketId}/notes': {
      post: {
        operationId: 'addNote',
        parameters: [{ name: 'ticketId', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['text', 'channel'],
                properties: { text: { type: 'string' }, channel: { type: 'string', enum: ['email', 'mcp'] } },
              },
            },
          },
        },
        responses: { '200': { description: 'ok' } },
      },
    },
    '/codes/{code}': {
      get: {
        operationId: 'getCode',
        parameters: [
          { name: 'code', in: 'path', required: true, schema: { type: 'string', pattern: '^(a+)+$' } },
          { name: 'region', in: 'query', schema: { type: 'string', pattern: '^[a-z]{2}$' } },
        ],
        responses: { '200': { description: 'ok' } },
      },
    },
    '/sessions': {
      get: {
        operationId: 'getSession',
        parameters: [{ name: 'name', in: 'query', schema: { type: 'string', pattern: '^[A-Z]+[a-z]+$' } }],
        responses: { '200': { description: 'ok' } },
      },
    },
    '/hosts/{hostId}': {
      get: {
        operationId: 'getHost',
        parameters: [
          { name: 'hostId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'hostname', in: 'query', schema: { type: 'string', format: 'hostname' } },
        ],
        responses: { '200': { description: 'ok' } },
      },
    },
  },
};

/** The text of a call's isError result; fails the test when the call succeeded. */
async function refusalTextOf(call: Promise<CallToolResult>): Promise<string> {
  const result = await call;
  expect(result).toMatchObject({ isError: true, _meta: { code: 'INVALID_INPUT' } });
  return result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
}

describe('OpenAPI tool arguments', () => {
  const requestedUrls: string[] = [];
  const requestedBodies: unknown[] = [];
  const realFetch = global.fetch;
  let server: DirectMcpServer;

  beforeAll(async () => {
    global.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      requestedUrls.push(String(url));
      requestedBodies.push(typeof init?.body === 'string' ? JSON.parse(init.body) : undefined);
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    @App({
      id: 'desk',
      name: 'Desk',
      adapters: [
        OpenapiAdapter.init({
          name: 'desk',
          baseUrl: 'https://api.example.com',
          spec,
          maxCheckSteps: 2_000,
          inputTransforms: { perTool: { addNote: [{ inputKey: 'channel', inject: () => 'mcp' }] } },
        }),
      ],
    })
    class DeskApp {}

    server = await FrontMcpInstance.createDirect({
      info: { name: 'openapi-argument-validation', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterAll(async () => {
    global.fetch = realFetch;
    await server.dispose();
  });

  beforeEach(() => {
    requestedUrls.length = 0;
    requestedBodies.length = 0;
  });

  it('refuses a value the spec does not allow, and sends nothing', async () => {
    expect(await refusalTextOf(server.callTool('listTickets', { status: 'bogus' }))).toMatch(
      /Invalid arguments for tool 'listTickets': status:/,
    );
    expect(requestedUrls).toEqual([]);
  });

  it('names the first property that has a wrong value', async () => {
    const filter = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`size${i}`, 'large']));
    const text = await refusalTextOf(server.callTool('searchTickets', { filter }));

    expect(text.match(/filter\.size\d+: /g)).toHaveLength(1);
  });

  it('refuses a call that takes more steps to check than maxCheckSteps, names the argument, and sends nothing', async () => {
    const text = await refusalTextOf(server.callTool('listLabels', { ids: Array.from({ length: 200 }, (_, i) => i) }));
    expect(text).toContain(
      "Invalid arguments for tool 'listLabels': ids: too much work to check: it can take more than 2000",
    );
    expect(requestedUrls).toEqual([]);

    await server.callTool('listLabels', { ids: [1, 'urgent'] });
    expect(requestedUrls).toEqual(['https://api.example.com/tickets/labels?ids=1,urgent']);
  });

  it.each([0, 1.5, 100_000_001, NaN, Infinity])('takes no maxTotalSchemaNodes of %s', (maxTotalSchemaNodes) => {
    const options = {
      name: 'desk',
      baseUrl: 'https://api.example.com',
      spec,
      generateOptions: { maxTotalSchemaNodes },
    };
    expect(() => new OpenapiAdapter(options)).toThrow(
      '[OpenAPI Adapter: desk] generateOptions.maxTotalSchemaNodes must be a whole number from 1 to 100000000.',
    );
  });

  it.each([0, 1.5, 10_000_001, NaN])('takes no maxCheckSteps of %s', (maxCheckSteps) => {
    const options = { name: 'desk', baseUrl: 'https://api.example.com', spec, maxCheckSteps };
    expect(() => new OpenapiAdapter(options)).toThrow(
      '[OpenAPI Adapter: desk] maxCheckSteps must be a whole number from 1 to 10000000.',
    );
  });

  it('shortens the name of a property that a problem is about', async () => {
    const text = await refusalTextOf(server.callTool('searchTickets', { filter: { ['s'.repeat(2_000)]: 'large' } }));

    expect(text).toMatch(/filter\.s{493}\.\.\.: /);
  });

  it('sends a request for arguments the spec allows', async () => {
    const result = await server.callTool('listTickets', { status: 'open' });

    expect(result.isError).toBeFalsy();
    expect(requestedUrls).toEqual(['https://api.example.com/tickets?status=open']);
  });

  it('sends a body that matches more than one open oneOf branch', async () => {
    const result = await server.callTool('createPet', { body: { name: 'rex', barks: true } });

    expect(result.isError).toBeFalsy();
    expect(requestedUrls).toEqual(['https://api.example.com/tickets']);
  });

  it.each([
    ['a UUID with version nibble 0', '6ba7b810-9dad-01d1-80b4-00c04fd430c8'],
    ['a UUID of repeated digits', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'],
    ['a UUID the JSON Schema test suite counts as valid', '99c17cbb-656f-fcfb-a8b7-1df4b6c28c0b'],
  ])('treats format as an annotation and sends %s', async (_label, hostId) => {
    const result = await server.callTool('getHost', { hostId, hostname: 'my_host.internal' });

    expect(result.isError).toBeFalsy();
    expect(requestedUrls).toEqual([`https://api.example.com/hosts/${hostId}?hostname=my_host.internal`]);
  });

  it('refuses a value that does not match the pattern of its parameter', async () => {
    expect(await refusalTextOf(server.callTool('getCode', { code: 'aaa', region: 'EUROPE' }))).toMatch(
      /Invalid arguments for tool 'getCode': region:/,
    );
    expect(requestedUrls).toEqual([]);
  });

  it('checks a pattern with nested repetition while its text is short, and refuses a longer one', async () => {
    expect((await server.callTool('getCode', { code: 'aaa' })).isError).toBeFalsy();
    expect(requestedUrls).toHaveLength(1);
    expect(await refusalTextOf(server.callTool('getCode', { code: 'b' }))).toMatch(/code:/);
    expect(await refusalTextOf(server.callTool('getCode', { code: `${'a'.repeat(23)}!` }))).toMatch(
      /code: a text of 24 characters is not matched with the pattern \^\(a\+\)\+\$: /,
    );
    expect(requestedUrls).toHaveLength(1);
  });

  it('keeps a pattern whose quantifiers overlap only with the i flag, and checks it without flags', async () => {
    expect(await refusalTextOf(server.callTool('getSession', { name: 'ADA' }))).toMatch(
      /Invalid arguments for tool 'getSession': name:/,
    );
    expect(await refusalTextOf(server.callTool('getSession', { name: 'ada' }))).toMatch(/name:/);
    expect(requestedUrls).toEqual([]);
    expect((await server.callTool('getSession', { name: 'Ada' })).isError).toBeFalsy();
  });

  it('sends the spec default of a required parameter the model left out', async () => {
    const result = await server.callTool('exportTickets', {});

    expect(result.isError).toBeFalsy();
    expect(requestedUrls).toEqual(['https://api.example.com/tickets/export?format=csv']);
  });

  it('lists the default in the input schema', async () => {
    const { tools } = await server.listTools();
    const exportTickets = tools.find((listed) => listed.name === 'exportTickets');

    expect(exportTickets?.inputSchema.properties?.['format']).toMatchObject({ default: 'csv' });
  });

  it('sends the value the model gave over the default', async () => {
    await server.callTool('exportTickets', { format: 'json' });

    expect(requestedUrls).toEqual(['https://api.example.com/tickets/export?format=json']);
  });

  it('replaces an argument the server fills in when the model sends it anyway', async () => {
    const result = await server.callTool('addNote', { ticketId: 'T-1', text: 'Rebooted', channel: 'email' });

    expect(result.isError).toBeFalsy();
    expect(requestedUrls).toEqual(['https://api.example.com/tickets/T-1/notes']);
    expect(requestedBodies).toEqual([{ text: 'Rebooted', channel: 'mcp' }]);
  });
});

describe('OpenAPI 3.1 tool arguments', () => {
  const requestedUrls: string[] = [];
  const realFetch = global.fetch;
  let server: DirectMcpServer;

  beforeAll(async () => {
    global.fetch = (async (url: string | URL | Request) => {
      requestedUrls.push(String(url));
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    @App({
      id: 'codes',
      name: 'Codes',
      adapters: [
        OpenapiAdapter.init({
          name: 'codes',
          baseUrl: 'https://api.example.com',
          spec: {
            openapi: '3.1.0',
            info: { title: 'Codes', version: '1.0.0' },
            paths: {
              '/codes': {
                post: {
                  operationId: 'saveCodes',
                  requestBody: {
                    required: true,
                    content: {
                      'application/json': {
                        schema: {
                          type: 'object',
                          patternProperties: { '^(a+)+$': { type: 'string' } },
                          additionalProperties: false,
                        },
                      },
                    },
                  },
                  responses: { '200': { description: 'ok' } },
                },
              },
            },
          } as unknown as OAS30.OpenAPIObject,
        }),
      ],
    })
    class CodesApp {}

    server = await FrontMcpInstance.createDirect({
      info: { name: 'openapi-argument-validation-3-1', version: '1.0.0' },
      apps: [CodesApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterAll(async () => {
    global.fetch = realFetch;
    await server.dispose();
  });

  it('checks property names with a pattern with nested repetition, and refuses a name that is too long for it', async () => {
    expect((await server.callTool('saveCodes', { body: { aaa: 'x' } })).isError).toBeFalsy();
    expect(requestedUrls).toEqual(['https://api.example.com/codes']);
    expect(await refusalTextOf(server.callTool('saveCodes', { body: { b: 'x' } }))).toMatch(/body/);
    expect(await refusalTextOf(server.callTool('saveCodes', { body: { [`${'a'.repeat(23)}!`]: 'x' } }))).toMatch(
      /body: a property name of 24 characters is not matched /,
    );
    expect(requestedUrls).toHaveLength(1);
  });
});

describe('the arguments a tool does not check', () => {
  async function warningsFor(schema: Record<string, unknown>, options = {}): Promise<unknown[][]> {
    const logger = createMockLogger();
    const parameters = [{ name: 'code', in: 'query', schema }] as OAS30.ParameterObject[];
    const adapter = new OpenapiAdapter({
      name: 'desk',
      baseUrl: 'https://api.example.com',
      spec: {
        openapi: '3.0.0',
        info: { title: 'Desk', version: '1.0.0' },
        paths: {
          '/codes': { get: { operationId: 'listCodes', parameters, responses: { '200': { description: 'ok' } } } },
        },
      },
      logger,
      ...options,
    });
    await adapter.fetch();
    return logger.warn.mock.calls;
  }

  it.each([
    ['a keyword the check does not support', { type: 'string', not: { enum: ['x'] } }, '/properties/code/not'],
    [
      'a pattern that is one only with Unicode',
      { type: 'string', pattern: '^[\\u0020-\\uD7FF\\uD800\\uDC00-\\uDBFF\\uDFFF]*$' },
      '/properties/code/pattern',
    ],
  ])('are named in one warning: %s', async (_case, schema, pointer) => {
    expect(await warningsFor(schema)).toEqual([
      [`[listCodes] Arguments are not checked against ${pointer} of the input schema, only by the API`],
    ]);
  });

  const not = { enum: ['x'] };
  it('are named up to the tenth, with 100 characters of each', async () => {
    const properties = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`p${index}`, { not }]));
    const [[many]] = await warningsFor({ type: 'object', properties });
    const [[long]] = await warningsFor({ type: 'object', properties: { ['p'.repeat(200)]: { not } } });

    expect(many).toMatch(/\/properties\/p9\/not, and 2 more of the input schema, only by the API$/);
    expect(long).toContain(`against ${'/properties/code/properties/'.padEnd(100, 'p')}... of the input schema`);
  });

  it('are those a $ref to # describes, with references kept', async () => {
    const schema = { type: 'object', properties: { parent: { $ref: '#' } } };
    const schemaTransforms = { output: { global: () => ({ type: 'object' }) } };

    expect(await warningsFor(schema, { loadOptions: { dereference: false }, schemaTransforms })).toEqual([
      [
        '[listCodes] Arguments are not checked against /properties/code/properties/parent/$ref of the input schema, ' +
          'only by the API',
      ],
    ]);
  });

  it('bring a warning for a union that is too large for maxCheckSteps, and none for one of constants', async () => {
    const limits = { anyOf: Array.from({ length: 300 }, (_, index) => ({ type: 'string', minLength: index + 1 })) };
    const constants = { oneOf: Array.from({ length: 300 }, (_, index) => ({ const: `c${index}` })) };

    expect(await warningsFor(limits, { maxCheckSteps: 10_000 })).toEqual([
      [
        '[listCodes] The union at /properties/code of the input schema is too large: to check any value of it can take ' +
          'more than 10000 steps, so a call with one is refused. Raise maxCheckSteps, or write the constants among its ' +
          'branches as one enum',
      ],
    ]);
    expect(await warningsFor(constants, { maxCheckSteps: 10_000 })).toEqual([]);
  });

  it('bring a warning for an object with more properties than a check can read, and refuse a value for it', async () => {
    const wide = (size: number) => ({
      type: 'object',
      properties: Object.fromEntries(Array.from({ length: size }, (_, index) => [`name${index}`, { type: 'string' }])),
    });
    expect(await warningsFor(wide(12_481))).toEqual([
      [
        '[listCodes] The object at /properties/code of the input schema declares more properties than a check can read ' +
          '(12480), so a call with one is refused. Put some of them into objects of their own, or describe equal ones ' +
          'with additionalProperties or patternProperties',
      ],
    ]);
    expect(await warningsFor(wide(12_480))).toEqual([]);
    expect(checkValue(compileSchemaCheck(wide(12_481)).schema, {})).toEqual({
      ok: false,
      isTooMuch: true,
      problems: [
        {
          path: [],
          message:
            'its schema declares an object with 12481 properties, and a check can read 12480: every object there is refused',
        },
      ],
    });
  });

  it('takes what a union of constants takes, with a list or an object among them too', () => {
    const takes = (schema: object, value: unknown) => checkValue(compileSchemaCheck(schema).schema, value).ok;
    const texts = { oneOf: [{ enum: ['a', 'b', 1] }, { const: 'b' }, { const: null }] };
    expect(['a', 'b', 1, null, 'c'].map((value) => takes(texts, value))).toEqual([true, false, true, true, false]);

    const lists = { oneOf: [{ enum: [[1, 2], 'a'] }, { const: 'a' }, { const: { a: 1 } }] };
    expect([1, 'a', { a: 1 }].map((value) => takes(lists, value))).toEqual([false, false, false]);
  });

  it('bring a warning for a pattern that can take too long for 1,000 characters', async () => {
    expect(await warningsFor({ type: 'string', pattern: '^(a+)+$' })).toEqual([
      [
        '[listCodes] The pattern ^(a+)+$ at /properties/code of the input schema can take too long for a text of ' +
          '1,000 characters. The call is refused then, and not sent to the API',
      ],
    ]);
  });

  it('bring no warning when every keyword is checked', async () => {
    expect(await warningsFor({ maxLength: 3, pattern: '^[a-z]+$' })).toEqual([]);
  });

  it.each([
    ['', true],
    [', with references kept', false],
  ])('bring no warning for a $ref to # in the whole schema that an option gives%s', async (_case, dereference) => {
    const loadOptions = { dereference };
    const schemaTransforms = { input: { global: () => ({ type: 'object', properties: { code: { $ref: '#' } } }) } };

    expect(await warningsFor({ type: 'string' }, { loadOptions, schemaTransforms })).toEqual([]);
  });

  it('bring no warning for a $ref that an input transform adds to the schema it is given, with references kept', async () => {
    const toFirst = (schema: JsonSchemaType) => {
      Object.assign(schema.properties ?? {}, { second: { $ref: '#/properties/code' } });
      return schema;
    };
    const options = { loadOptions: { dereference: false }, schemaTransforms: { input: { global: toFirst } } };

    expect(await warningsFor({ type: 'string' }, options)).toEqual([]);
  });
});
