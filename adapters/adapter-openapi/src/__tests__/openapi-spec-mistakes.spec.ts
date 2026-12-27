/**
 * A mistake in the schemas of an OpenAPI document does not stop the server: what can't be read is left out, and one
 * warning names the places, so that the document can be corrected.
 */
import { FrontMcpToolTokens } from '@frontmcp/sdk';

import OpenapiAdapter from '../openapi.adapter';
import type { OpenApiAdapterOptions } from '../openapi.types';
import { createMockLogger } from './fixtures';

const responses = { '200': { description: 'ok' } };
const query = (...schemas: unknown[]) =>
  schemas.map((schema, index) => ({ name: `q${index}`, in: 'query', schema }) as Record<string, unknown>);

async function load(
  paths: Record<string, unknown>,
  loadOptions?: OpenApiAdapterOptions['loadOptions'],
  { baseUrl = 'https://api.example.com', ...document }: Record<string, unknown> = {},
): Promise<{ tools: string[]; warnings: string[] }> {
  const logger = createMockLogger();
  const adapter = new OpenapiAdapter({
    name: 'shop',
    baseUrl,
    spec: { openapi: '3.0.3', info: { title: 'Shop', version: '1.0.0' }, paths, ...document },
    loadOptions,
    logger,
  } as unknown as OpenApiAdapterOptions);
  const { tools = [] } = await adapter.fetch();
  return {
    tools: tools.map(
      (tool) => (tool as unknown as Record<symbol, { name: string }>)[FrontMcpToolTokens.metadata]?.name ?? '',
    ),
    warnings: logger.warn.mock.calls.map(([message]) => String(message)),
  };
}

describe('mistakes in the schemas of a spec', () => {
  it.each([
    ['a type that does not exist', { type: 'secret-word' }, '/type'],
    ['a pattern that is no regular expression', { type: 'string', pattern: 'secret-word(' }, '/pattern'],
    ['a limit that is no number', { type: 'string', maxLength: 'secret-word' }, '/maxLength'],
  ])('are named by their place, without what stands there: %s', async (_case, schema, keyword) => {
    const { tools, warnings } = await load({
      '/orders': { get: { operationId: 'listOrders', parameters: query(schema), responses } },
    });

    expect(tools).toEqual(['listOrders']);
    expect(warnings).toEqual([
      '[OpenAPI Adapter: shop] The spec has mistakes in its schemas, so a tool can take a value that only the API ' +
        `refuses (/paths/~1orders/get/parameters/0/schema${keyword})`,
    ]);
  });

  it('are one warning, however many there are', async () => {
    const mistakes = Array.from({ length: 12 }, () => ({ type: 'int' }));
    const { warnings } = await load({
      '/orders': { get: { operationId: 'listOrders', parameters: query(...mistakes), responses } },
    });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/\/parameters\/9\/schema\/type, and 2 more\)$/);
  });

  it('are named again after a rebuild only where the warning is another one', async () => {
    const logger = createMockLogger();
    const inHeader = (schema: object) => [{ name: 'X-Size', in: 'header', schema }];
    const document = (type: string) => ({
      openapi: '3.0.3',
      info: { title: 'Shop', version: '1.0.0' },
      paths: {
        '/orders': { get: { operationId: 'a', parameters: inHeader({ type }), security: [{ login: [] }], responses } },
      },
    });
    const adapter = new OpenapiAdapter({
      name: 'shop',
      baseUrl: 'https://api.example.com',
      spec: document('int'),
      inputTransforms: { global: [{ inputKey: 'tenant', inject: () => 't-1' }] },
      logger,
    } as unknown as OpenApiAdapterOptions);
    const warnedBy = async () => {
      logger.warn.mockClear();
      await adapter.fetch();
      return logger.warn.mock.calls.map(([message]) => /mistakes|'login'|'tenant'/.exec(String(message))?.[0]);
    };
    const rebuildWith = (type: string) => {
      Object.assign(adapter.options, { spec: document(type) });
      Object.assign(adapter, { generator: undefined });
      return warnedBy();
    };

    expect(await warnedBy()).toEqual(['mistakes', "'login'", "'tenant'"]);
    expect(await warnedBy()).toEqual([]);
    expect(await rebuildWith('string')).toEqual([]);
    expect(await rebuildWith('int')).toEqual(['mistakes']);
  });

  it('cannot forge a line of the log with the key of a path', async () => {
    const { warnings } = await load({
      '/orders\nforged': { get: { operationId: 'listOrders', parameters: query({ type: 'int' }), responses } },
    });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('/paths/~1orders');
    expect(warnings[0]).not.toContain('\n');
  });

  it('bring no warning when there are none', async () => {
    const { warnings } = await load({
      '/orders': {
        get: { operationId: 'listOrders', parameters: query({ type: 'string', pattern: '^[a-z]+$' }), responses },
      },
    });

    expect(warnings).toEqual([]);
  });
});

describe('a summary or description of a spec that is not text', () => {
  it.each([
    ['a number', { summary: 20_240_131 }, 'summary', undefined],
    ['nothing after the colon', { description: null }, 'description', undefined],
    ['a number, in a document that is not validated', { summary: 20_240_131 }, 'summary', { validate: false }],
  ])('is named by its place, and the tool is made without it: %s', async (_case, fields, field, loadOptions) => {
    const { tools, warnings } = await load(
      { '/orders': { get: { operationId: 'listOrders', ...fields, responses } } },
      loadOptions,
    );

    expect(tools).toEqual(['listOrders']);
    expect(warnings).toEqual([
      '[OpenAPI Adapter: shop] The spec has fields of another type than OpenAPI gives them, so a tool is made ' +
        `without them (/paths/~1orders/get/${field})`,
    ]);
  });
});

describe('an operation of a spec that makes no tool', () => {
  const components = { securitySchemes: { key: { type: 'apiKey', in: 'header', name: 'X-Key' } } };
  const orders = { '/orders': { get: { operationId: 'listOrders', responses } } };
  const reason = 'The spec has operations that make no tool, for a reason written to the console';

  it.each([
    ['a security scheme that is not defined', { security: [{ secretWord: [] }] }, `${reason} (/paths/~1carts/get)`],
    [
      'a parameter in no place of a request',
      { parameters: [{ name: 'secretWord', in: 'body' }] },
      `${reason} (/paths/~1carts/get/parameters/0)`,
    ],
    [
      'scopes that cannot be read',
      { security: [{ key: { secretWord: true } }] },
      'The spec has security requirements that cannot be read, so a tool is made without them, or not made ' +
        '(/paths/~1carts/get/security/0/key)',
    ],
  ])('is named by its place: %s', async (_case, operation, warning) => {
    const printed = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const carts = { '/carts': { get: { operationId: 'listCarts', responses, ...operation } } };
    const { tools, warnings } = await load({ ...orders, ...carts }, { validate: false }, { components });

    expect(tools).toEqual(['listOrders']);
    expect(warnings).toEqual([`[OpenAPI Adapter: shop] ${warning}`]);
    expect(printed.mock.calls).toEqual([['Failed to generate tool for GET /carts:', expect.any(String)]]);
    printed.mockRestore();
  });
});

describe('a URL or a path of a spec with a part a request does not send', () => {
  const orders = (path: string) => ({ [path]: { get: { operationId: 'listOrders', responses } } });
  const servers = [{ url: 'https://doc.example.com/?key=secret-word' }];

  it('is named by its place: a fragment in a path', async () => {
    const { tools, warnings } = await load(orders('/orders#open'));

    expect(tools).toEqual(['listOrders']);
    expect(warnings).toEqual([
      "[OpenAPI Adapter: shop] The spec has paths with a fragment ('#'), which a request never sends (/paths/~1orders#open)",
    ]);
  });

  it('is named by its place: a query in a server URL, where no baseUrl takes its place', async () => {
    expect((await load(orders('/orders'), undefined, { servers, baseUrl: '' })).warnings).toEqual([
      '[OpenAPI Adapter: shop] The spec has server URLs with a query or a fragment, which no path can be added to: ' +
        'set baseUrl (/servers/0/url)',
    ]);
    expect((await load(orders('/orders'), undefined, { servers })).warnings).toEqual([]);
  });

  it('brings no warning for a schema that contains itself', async () => {
    const Category = { type: 'object', properties: { parent: { $ref: '#/components/schemas/Category' } } };
    const parameters = query({ $ref: '#/components/schemas/Category' });
    const paths = { '/orders': { get: { operationId: 'listOrders', parameters, responses } } };

    expect(await load(paths, undefined, { components: { schemas: { Category } } })).toEqual({
      tools: ['listOrders'],
      warnings: [],
    });
  });
});

describe('a $ref of a spec that leads to nothing', () => {
  const paths = {
    '/orders': {
      get: { operationId: 'listOrders', parameters: query({ $ref: '#/components/schemas/Gone' }), responses },
      post: { operationId: 'createOrder', requestBody: { $ref: '#/components/requestBodies/Gone' }, responses },
    },
  };

  it.each([
    ['resolved', undefined, ['listOrders', 'createOrder']],
    ['kept', { dereference: false }, ['listOrders']],
  ])('is named by its place when references are %s', async (_case, loadOptions, expected) => {
    const { tools, warnings } = await load(paths, loadOptions);

    expect(tools).toEqual(expected);
    const warning = warnings.filter((text) => text.includes('The spec has $refs that are not resolved'));
    expect(warning).toHaveLength(1);
    expect(warning[0]).toContain('/paths/~1orders/get/parameters/0/schema');
    expect(warning[0]).toContain('/paths/~1orders/post/requestBody');
    expect(warning[0]).not.toContain('Gone');
  });
});
