/**
 * An operation that requires a security scheme its document does not define makes a tool, and its calls hold no
 * credential. The adapter says so when the server starts.
 */
import OpenapiAdapter from '../openapi.adapter';
import type { OpenApiAdapterOptions } from '../openapi.types';
import { startEchoApi, type EchoApi } from './echo-api.fixture';
import { createMockLogger } from './fixtures';

const operation = (operationId: string, security?: unknown) => ({
  operationId,
  ...(security !== undefined && { security }),
  responses: { '200': { description: 'ok' } },
});
const login = [{ login: [] }];

async function start(document: Record<string, unknown>, options: Partial<OpenApiAdapterOptions> = {}) {
  const logger = createMockLogger();
  const adapter = new OpenapiAdapter({
    name: 'shop',
    baseUrl: 'https://api.example.com',
    spec: { openapi: '3.0.3', info: { title: 'Shop', version: '1.0.0' }, ...document },
    ...options,
    logger,
  } as unknown as OpenApiAdapterOptions);
  const { tools = [] } = await adapter.fetch();
  const warnings = logger.warn.mock.calls.map(([message]) => String(message).replace('[OpenAPI Adapter: shop] ', ''));
  return { tools, warnings };
}

const warningOf = (scheme: string, count: string, operations: string, unless = '') =>
  `The spec requires the security scheme '${scheme}' and does not define it, so staticAuth, authProviderMapper and ` +
  `securityResolver cannot fill it, and calls of ${count} are sent without a credential${unless} (${operations})`;

describe('a security scheme the document requires and does not define', () => {
  const carts = { '/carts': { get: operation('listCarts', login) } };

  it('is named once, with the operations that are called without a credential', async () => {
    const paths = {
      '/carts': { get: operation('listCarts'), post: operation('addCart', [{ 'sign\nin': [], login: [] }]) },
      '/health': { get: operation('health', []) },
    };
    const { tools, warnings } = await start({ paths, security: login });

    expect(tools).toHaveLength(3);
    expect(warnings).toEqual([
      warningOf('login', '2 operations', 'GET /carts, POST /carts'),
      warningOf('sign\\nin', '1 operation', 'POST /carts'),
    ]);
  });

  it('is named in an operation of a method of its own', async () => {
    const paths = { '/carts': { additionalOperations: { LINK: operation('linkCart', login) } } };

    expect((await start({ openapi: '3.2.0', paths })).warnings).toEqual([
      warningOf('login', '1 operation', 'LINK /carts'),
    ]);
  });

  it.each([
    ['in no list', { login: [] }],
    ['in a list with entries that are none', ['login', ['login'], null, { login: [] }]],
  ])('is named for a requirement of the document that is %s, without validation', async (_case, security) => {
    const document = { paths: { '/carts': { get: operation('listCarts') } }, security };
    const { tools, warnings } = await start(document, { loadOptions: { validate: false } });

    expect(tools).toHaveLength(1);
    expect(warnings).toContain(warningOf('login', '1 operation', 'GET /carts'));
  });

  it('is named without the user name and password of a URL', async () => {
    const scheme = 'https://desk:pass-1@auth.example.com/api.json#/components/securitySchemes/login';
    const paths = { '/carts': { get: operation('listCarts', [{ [scheme]: [] }]) } };

    expect((await start({ openapi: '3.2.0', paths })).warnings).toEqual([
      warningOf(scheme.replace('desk:pass-1@', ''), '1 operation', 'GET /carts'),
    ]);
  });

  it('brings ten operations and ten schemes at most, and the number of the others', async () => {
    const many = Array.from({ length: 12 }, (_, index) => `/o${index + 10}`);
    const shared = Object.fromEntries(many.map((path) => [path, { get: operation(`get${path.slice(1)}`, login) }]));
    const first = many.slice(0, 10).map((path) => `GET ${path}`);
    expect((await start({ paths: shared })).warnings).toEqual([
      warningOf('login', '12 operations', `${first.join(', ')}, and 2 more`),
    ]);

    const each = Object.fromEntries(
      many.map((path, index) => [path, { get: operation(`get${path.slice(1)}`, [{ [`s${index}`]: [] }]) }]),
    );
    const { warnings } = await start({ paths: each });
    expect(warnings).toHaveLength(11);
    expect(warnings[10]).toBe('The spec requires 2 more security schemes it does not define');
  });

  it.each<[string, Record<string, unknown>]>([
    ['the API takes a call without a credential', { paths: { '/carts': { get: operation('a', [...login, {}]) } } }],
    ['the operation requires nothing', { paths: { '/carts': { get: operation('a', []) } }, security: login }],
    [
      'the operation can be called with a scheme that is defined',
      {
        paths: { '/carts': { get: operation('a', [...login, { key: [] }]) } },
        components: { securitySchemes: { key: { type: 'apiKey', in: 'header', name: 'X-Key' } } },
      },
    ],
  ])('brings no warning when %s', async (_case, document) => {
    const { tools, warnings } = await start(document, { staticAuth: { apiKey: 'k-1' } });

    expect(tools).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it.each<[string, Partial<OpenApiAdapterOptions>, string | undefined]>([
    ['Authorization in additionalHeaders', { additionalHeaders: { authorization: 'Bearer t-1' } }, undefined],
    ['an empty Authorization in additionalHeaders', { additionalHeaders: { authorization: '' } }, ''],
    ['another header in additionalHeaders', { additionalHeaders: { 'X-Key': 'k-1' } }, 'unless'],
    ['headersMapper', { headersMapper: (_ctx, headers) => headers }, 'unless'],
    ['staticAuth', { staticAuth: { jwt: 't-1' } }, ''],
    ['securityResolver', { securityResolver: () => ({ jwt: 't-1' }) }, ''],
    ['authProviderMapper', { authProviderMapper: { login: () => 't-1' } }, ''],
  ])('says what is known of the credential with %s', async (_case, options, unless) => {
    const suffix = unless ? ', unless additionalHeaders or headersMapper add one' : '';

    expect((await start({ paths: carts }, options)).warnings).toEqual(
      unless === undefined ? [] : [warningOf('login', '1 operation', 'GET /carts', suffix)],
    );
  });

  describe('in a call', () => {
    let api: EchoApi;
    beforeAll(async () => {
      api = await startEchoApi();
    });
    afterAll(() => api.close());

    it.each<[string, Partial<OpenApiAdapterOptions>, string | undefined]>([
      ['is not filled by staticAuth', { staticAuth: { jwt: 't-1' } }, undefined],
      ['is not filled by securityResolver', { securityResolver: () => ({ jwt: 't-1' }) }, undefined],
      ['is not filled by authProviderMapper', { authProviderMapper: { login: () => 't-1' } }, undefined],
      ['has the header of additionalHeaders', { additionalHeaders: { Authorization: 'Bearer t-1' } }, 'Bearer t-1'],
    ])('%s', async (_case, options, authorization) => {
      api.received.length = 0;
      const { tools } = await start({ paths: carts }, { ...options, baseUrl: api.url });
      const run = (tools[0] as unknown as () => (input: object, context: object) => Promise<unknown>)();
      await run({}, { context: { authInfo: {} } });

      expect(api.received.map(({ headers }) => headers['authorization'])).toEqual([authorization]);
    });
  });
});
