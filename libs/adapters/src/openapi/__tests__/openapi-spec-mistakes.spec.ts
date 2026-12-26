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
  document: Record<string, unknown> = {},
): Promise<{ tools: string[]; warnings: string[] }> {
  const logger = createMockLogger();
  const adapter = new OpenapiAdapter({
    name: 'shop',
    baseUrl: 'https://api.example.com',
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
