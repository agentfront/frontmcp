/**
 * What an adapter says at startup of an address no call can use, how the operations OpenAPI 3.2 adds are filtered and
 * secured, and what a caller reads of an argument or an answer that fails.
 */
import { OpenAPIToolGenerator, type McpOpenAPITool } from 'mcp-from-openapi';

import { FrontMcpToolTokens, InvalidInputError } from '@frontmcp/sdk';

import OpenapiAdapter from '../openapi.adapter';
import { forceJwtSecurity, removeSecurityFromOperations } from '../openapi.spec-utils';
import type { OpenApiAdapterOptions } from '../openapi.types';
import { buildRequest } from '../openapi.utils';
import { createMockLogger } from './fixtures';

const responses = { '200': { description: 'OK' } };
const documentWith = (paths: object, extra: object = {}) => ({
  openapi: '3.2.0',
  info: { title: 'Items', version: '1.0.0' },
  paths,
  ...extra,
});
const ITEMS = {
  '/items': {
    get: { operationId: 'listItems', responses },
    query: { operationId: 'searchItems', responses },
    additionalOperations: { PURGE: { operationId: 'purgeItems', responses } },
  },
};

function adapterFor(options: Record<string, unknown>) {
  const logger = createMockLogger();
  const adapter = new OpenapiAdapter({
    name: 'items',
    baseUrl: 'https://api.example.com',
    spec: documentWith(ITEMS),
    logger,
    ...options,
  } as unknown as OpenApiAdapterOptions);
  return { adapter, logger };
}

async function namesOf(options: Record<string, unknown>): Promise<string[]> {
  const { tools = [] } = await adapterFor(options).adapter.fetch();
  const metadataOf = (tool: unknown) => (tool as Record<symbol, { name: string }>)[FrontMcpToolTokens.metadata];
  return tools.map((tool) => metadataOf(tool).name).sort();
}

describe('operations that OpenAPI 3.2 adds', () => {
  it('are chosen by the method query, and by operation id', async () => {
    expect(await namesOf({ generateOptions: { includeMethods: ['QUERY'] } })).toEqual(['searchItems']);
    expect(await namesOf({ generateOptions: { excludeMethods: ['query'] } })).toEqual(['listItems', 'purgeItems']);
    expect(() => adapterFor({ generateOptions: { excludeMethods: ['PURGE'] } })).toThrow(
      /"PURGE", which is not an HTTP method; use one of .*query\. Filter an additionalOperations method/,
    );
  });

  it('get and lose a security requirement as the others do, only where the version has them', () => {
    const securityOf = (document: object) => {
      const { '/items': item } = (document as { paths: typeof ITEMS }).paths;
      return [item.get, item.query, item.additionalOperations.PURGE].map(
        (operation) => (operation as { security?: unknown }).security,
      );
    };
    const document = documentWith(ITEMS) as unknown as Parameters<typeof forceJwtSecurity>[0];
    const secured = forceJwtSecurity(document);
    const required = [{ BearerAuth: [] }];

    expect(securityOf(secured)).toEqual([required, required, required]);
    expect(securityOf(forceJwtSecurity(document, { operations: ['searchItems'] }))).toEqual([
      undefined,
      required,
      undefined,
    ]);
    expect(securityOf(removeSecurityFromOperations(secured))).toEqual([[], [], []]);
    expect(securityOf(forceJwtSecurity({ ...document, openapi: '3.0.3' }))).toEqual([required, undefined, undefined]);
  });
});

describe('an address no call can use', () => {
  it('is named at startup and by the call where neither baseUrl nor the document has one', async () => {
    const { adapter, logger } = adapterFor({ baseUrl: undefined });
    const { tools = [] } = await adapter.fetch();
    const call = (tools[0] as unknown as () => (input: object, ctx: object) => Promise<unknown>)();

    expect(tools).toHaveLength(3);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /names no server with an http\(s\) address for GET \/items, QUERY \/items, PURGE \/items, .* Set baseUrl/,
      ),
    );
    await expect(call({}, { context: { authInfo: {} } })).rejects.toThrow(
      '[OpenAPI Adapter: items] The document names no server with an http(s) address for GET /items, so no call can be sent. Set baseUrl',
    );
  });

  it('is not named where the document has one', async () => {
    const spec = documentWith(ITEMS, { servers: [{ url: 'https://items.example.com' }] });
    const { adapter, logger } = adapterFor({ baseUrl: undefined, spec });

    expect((await adapter.fetch()).tools).toHaveLength(3);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('is named at startup where baseUrl has a fragment', () => {
    const { logger } = adapterFor({ baseUrl: 'https://api.example.com/v1#stable' });

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("baseUrl has a fragment ('#')"));
    expect(adapterFor({}).logger.warn).not.toHaveBeenCalled();
  });
});

describe('errors for arguments of a wrong shape', () => {
  it('are ones the caller reads', async () => {
    const parameters = [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }];
    const document = documentWith({ '/items/{id}': { get: { operationId: 'getItem', parameters, responses } } });
    const [tool] = await (await OpenAPIToolGenerator.fromJSON(document)).generateTools();
    const requestFor = (input: Record<string, unknown>) => () =>
      buildRequest(tool as McpOpenAPITool, input, { headers: {}, query: {}, cookies: {} }, 'https://api.example.com');

    for (const input of [{ id: { nested: true } }, { id: ['7'] }, {}]) {
      expect(requestFor(input)).toThrow(InvalidInputError);
    }
    expect(requestFor({ id: ['7'] })).toThrow("path parameter 'id' cannot be an array");
  });
});

describe('the error for a missing credential', () => {
  const documentOf = (scheme: object) =>
    documentWith(
      { '/items': { get: { operationId: 'listItems', security: [{ Auth: [] }], responses } } },
      { components: { securitySchemes: { Auth: scheme } } },
    );
  const errorFor = (scheme: object) =>
    adapterFor({ spec: documentOf(scheme), authProviderMapper: { Other: () => 'x' } })
      .adapter.fetch()
      .then(
        () => 'no error',
        (error: Error) => error.message,
      );

  it('names an API key by its header, and a function for digest', async () => {
    const apiKey = await errorFor({ type: 'apiKey', in: 'header', name: 'X-App-Key' });
    expect(apiKey).toContain("staticAuth: { apiKeys: { 'X-App-Key': process.env.API_CREDENTIAL } }");

    const digest = await errorFor({ type: 'http', scheme: 'digest' });
    expect(digest).toContain('staticAuth: { customResolver: () => authorizationHeader() }');
    expect(digest).toContain("'Auth' takes no such function: use securityResolver");
  });

  it('names a way that works for digest', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    try {
      const staticAuth = { customResolver: () => 'Digest username="ada"' };
      const spec = documentOf({ type: 'http', scheme: 'digest' });
      const { tools } = await adapterFor({ spec, staticAuth }).adapter.fetch();
      const call = (tools?.[0] as unknown as () => (input: object, ctx: object) => Promise<unknown>)();
      await call({}, { context: { authInfo: {} } });

      const [, request] = fetchMock.mock.calls[0];
      expect((request?.headers as Headers).get('authorization')).toBe('Digest username="ada"');
    } finally {
      fetchMock.mockRestore();
    }
  });
});
