/**
 * Several operations of a document can share a tool name. The first by path and method has it, the names of the others
 * end in a hash, and a line at startup says so for a name that is the key of a per-tool option.
 */
import { FrontMcpToolTokens } from '@frontmcp/sdk';

import OpenapiAdapter from '../openapi.adapter';
import type { OpenApiAdapterOptions } from '../openapi.types';
import { createMockLogger } from './fixtures';

const operation = (operationId?: string) => ({
  ...(operationId && { operationId }),
  parameters: ['tenant', 'page'].map((name) => ({ name, in: 'query', schema: { type: 'string' } })),
  responses: { '200': { description: 'ok' } },
});
const get = (operationId?: string) => ({ get: operation(operationId) });
const tenant = [{ inputKey: 'tenant', inject: () => 'acme' }];
const forItems: Partial<OpenApiAdapterOptions> = { inputTransforms: { perTool: { getItems: tenant } } };

async function start(paths: Record<string, unknown>, options: Partial<OpenApiAdapterOptions> = {}) {
  const logger = createMockLogger();
  const adapter = new OpenapiAdapter({
    name: 'shop',
    baseUrl: 'https://api.example.com',
    spec: { openapi: '3.0.3', info: { title: 'Shop', version: '1.0.0' }, paths },
    loadOptions: { validate: false },
    logger,
    ...options,
  } as unknown as OpenApiAdapterOptions);
  const { tools = [] } = await adapter.fetch();
  const inputs = tools.map((tool) => {
    const { name, rawInputSchema } = (
      tool as unknown as Record<symbol, { name: string; rawInputSchema: { properties: object } }>
    )[FrontMcpToolTokens.metadata];
    return [name, Object.keys(rawInputSchema.properties)];
  });
  return {
    inputs: Object.fromEntries(inputs) as Record<string, string[]>,
    lines: logger.warn.mock.calls.map(([message]) => String(message)).filter((line) => line.includes(' share ')),
  };
}

const lineFor = (name: string, options: string, first: string, others: string, count = 2): string =>
  `[OpenAPI Adapter: shop] ${count} operations of the spec share the tool name '${name}', a key of ${options}. ` +
  `What is set for it applies only to ${first}, the first by path and method: ${others}. ` +
  'Give these operations an operationId of their own and use the name the tool gets from it as the key';

describe('a tool name that operations share, as the key of a per-tool option', () => {
  it.each([
    ['in the order of their paths', { '/a': get('getItems'), '/b': get('getItems') }],
    ['the other way round', { '/b': get('getItems'), '/a': get('getItems') }],
  ])('is the one of the first path when the document has them %s', async (_case, paths) => {
    const { inputs, lines } = await start(paths, forItems);

    expect(inputs).toEqual({ getItems: ['page'], getItems_9c138a04: ['tenant', 'page'] });
    expect(lines).toEqual([lineFor('getItems', 'inputTransforms.perTool', 'GET /a', "GET /b is 'getItems_9c138a04'")]);
  });

  it('is the one of the first method when they have the same path', async () => {
    const { inputs, lines } = await start(
      { '/a': { post: operation('getItems'), get: operation('getItems') } },
      forItems,
    );

    expect(lines).toEqual([
      lineFor('getItems', 'inputTransforms.perTool', 'GET /a', `POST /a is '${Object.keys(inputs)[1]}'`),
    ]);
  });

  it('is named with every option that has it as a key', async () => {
    const same = <T>(value: T) => ({ perTool: { getItems: value, other: value } });
    const { lines } = await start({ '/a': get('getItems'), '/b': get('getItems') }, {
      toolTransforms: same({ tags: ['items'] }),
      ...forItems,
      schemaTransforms: { input: same((schema) => schema), output: same((schema) => schema) },
      dataTransforms: {
        preToolTransforms: same({ transformDescription: (description: string) => description }),
        postToolTransforms: same({ transform: (data: unknown) => data }),
      },
    } as Partial<OpenApiAdapterOptions>);

    const options = [
      'toolTransforms',
      'inputTransforms',
      'schemaTransforms.input',
      'schemaTransforms.output',
      'dataTransforms.preToolTransforms',
      'dataTransforms.postToolTransforms',
    ];
    expect(lines).toEqual([
      lineFor(
        'getItems',
        options.map((option) => `${option}.perTool`).join(', '),
        'GET /a',
        "GET /b is 'getItems_9c138a04'",
      ),
    ]);
  });

  it('is named as an option writes it, with a prefix', async () => {
    const paths = { '/a': get('getItems'), '/b': get('getItems') };
    const { inputs, lines } = await start(paths, {
      toolTransforms: { global: { name: (name) => `api_${name}` }, perTool: { getItems: { tags: ['items'] } } },
      inputTransforms: { perTool: { api_getItems: tenant } },
    });

    expect(lines).toEqual([
      lineFor('getItems', 'toolTransforms.perTool', 'GET /a', "GET /b is 'getItems_9c138a04'"),
      lineFor('api_getItems', 'inputTransforms.perTool', 'GET /a', "GET /b is 'api_getItems_9c138a04'"),
    ]);
    expect(inputs).toEqual({ api_getItems: ['page'], api_getItems_9c138a04: ['tenant', 'page'] });
  });

  const long = 'items/'.repeat(12);
  const id = 'getItems'.repeat(20);
  it.each<[string, Record<string, unknown>, number | undefined]>([
    ['made of the paths', { '/items': get(), '/items/': get() }, undefined],
    ['cut to the default length', { [`/${long}`]: get(), [`/${long}/`]: get() }, undefined],
    ['cut to the default length, with a limit below 1', { [`/${long}`]: get(), [`/${long}/`]: get() }, 0],
    ['cut to the length MCP takes', { '/a': get(id), '/b': get(id) }, 500],
    ['cut to the length an option gives', { '/some/items/here': get(), '/some/items/here/': get() }, 14],
    ['cut at an underscore', { '/some/items/here': get(), '/some/items/here/': get() }, 18],
    ['cut to a length with no room for a hash', { '/some/items/here': get(), '/some/items/here/': get() }, 9],
  ])('is recognized when it is %s', async (_case, paths, maxToolNameLength) => {
    const generateOptions = { maxToolNameLength };
    const names = Object.keys((await start(paths, { generateOptions })).inputs);
    const perTool = Object.fromEntries(names.map((name) => [name, tenant]));
    const { lines } = await start(paths, { generateOptions, inputTransforms: { perTool } });

    expect(names).toHaveLength(2);
    const [first, second] = Object.keys(paths).map((path) => `GET ${path}`);
    expect(lines).toEqual([lineFor(names[0], 'inputTransforms.perTool', first, `${second} is '${names[1]}'`)]);
  });

  it('is not named with an operation that toolTransforms gives another name', async () => {
    const paths = { '/a': get('getItems'), '/b': get('getItems'), '/c': get('getItems') };
    const { inputs } = await start(paths);
    const [, second, third] = Object.keys(inputs);
    const { lines } = await start(paths, {
      toolTransforms: { perTool: { [second]: { name: 'getOlderItems' } } },
      ...forItems,
    });

    expect(lines).toEqual([lineFor('getItems', 'inputTransforms.perTool', 'GET /a', `GET /c is '${third}'`)]);
  });

  it('is named with the first five other operations', async () => {
    const paths = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((path) => [`/${path}`, get('getItems')]));
    const { lines } = await start(paths, forItems);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('] 7 operations of the spec share');
    expect(lines[0]).toMatch(/GET \/f is 'getItems_[0-9a-f]{8}', and 1 more\. /);
  });

  it('cannot forge a line of the log with a path', async () => {
    const { lines } = await start({ '/a\nforged': get('getItems'), '/b\nforged': get('getItems') }, forItems);

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('\n');
  });

  it.each<[string, Record<string, unknown>, Partial<OpenApiAdapterOptions>]>([
    ['the operations have names of their own', { '/a': get('getItems'), '/b': get('getMore') }, forItems],
    ['such a name is the operationId', { '/a': get('getItems'), '/b': get('getItems_9c138a04') }, forItems],
    ['no option has a key', { '/a': get('getItems'), '/b': get('getItems') }, { inputTransforms: { global: tenant } }],
    [
      'the key is another tool',
      { '/a': get('getItems'), '/b': get('getItems'), '/c': get('getMore') },
      { inputTransforms: { perTool: { getMore: tenant } } },
    ],
    [
      'the key is the name with the hash',
      { '/a': get('getItems'), '/b': get('getItems') },
      { inputTransforms: { perTool: { getItems_9c138a04: tenant } } },
    ],
    [
      'the key is the name an option gives the tool by its path',
      { '/a': get('getItems'), '/b': get('getItems') },
      {
        toolTransforms: { generator: ({ metadata }) => ({ name: `get_${metadata.path.slice(1)}` }) },
        inputTransforms: { perTool: { get_a: tenant, getItems: tenant } },
      },
    ],
  ])('brings no line when %s', async (_case, paths, options) => {
    expect((await start(paths, options)).lines).toEqual([]);
  });
});
