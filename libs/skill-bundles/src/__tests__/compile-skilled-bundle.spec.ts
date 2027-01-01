/**
 * The operations `compileSkilledBundleFromOpenApi` builds from an OpenAPI spec.
 *
 * Up to 1.11.0 a 2xx response documented by a description only (no `content`) compiled to the output
 * schema `{ "type": "null" }`, so every JSON answer failed with `expected null, received object`.
 */
import { z } from '@frontmcp/lazy-zod';

import { crossValidate, resolvedBundleSchema } from '../bundle/bundle.schema';
import { parseOverlay } from '../bundle/overlay-parser';
import { compileSkilledBundleFromOpenApi, type SkillOpenApiRef } from '../openapi/compile-skilled-bundle';

const JSON_ANSWER = { plan: 'growth', seats: 5 };

const invoiceSchema = {
  type: 'object',
  properties: { id: { type: 'string' }, status: { type: 'string' }, amount: { type: 'number' } },
  required: ['id', 'status', 'amount'],
};

const errorContent = {
  'application/json': { schema: { type: 'object', properties: { error: { type: 'string' } } } },
};

const billingSpec = {
  openapi: '3.0.3',
  info: { title: 'Billing', version: '1.0.0' },
  servers: [{ url: 'https://billing.example.com' }],
  paths: {
    '/v1/invoices': {
      get: {
        operationId: 'listInvoices',
        summary: 'List the invoices with the given ids',
        parameters: [
          {
            name: 'ids',
            in: 'query',
            required: true,
            style: 'form',
            explode: true,
            schema: { type: 'array', items: { type: 'string' } },
          },
        ],
        responses: {
          '200': {
            description: 'The invoices',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { invoices: { type: 'array', items: invoiceSchema } },
                  required: ['invoices'],
                },
              },
            },
          },
        },
      },
      post: {
        operationId: 'createInvoice',
        responses: { '201': { description: 'Created' }, '400': { description: 'Invalid', content: errorContent } },
      },
    },
    '/v1/invoices/{id}': {
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      head: { operationId: 'invoiceExists', responses: { '200': { description: 'The invoice exists' } } },
      delete: {
        operationId: 'voidInvoice',
        tags: ['invoices', 'destructive'],
        'x-frontmcp': { tags: ['destructive', 'irreversible'] },
        responses: { '204': { description: 'Voided' } },
      },
      put: { operationId: 'resetInvoice', responses: { '205': { description: 'Reset' } } },
      patch: {
        operationId: 'patchInvoice',
        responses: { '200': { description: 'Patched', content: { 'application/json': {} } } },
      },
    },
    '/v1/account/plan': {
      get: {
        operationId: 'getAccountPlan',
        summary: 'Read the plan the account is on',
        responses: { '200': { description: 'The account plan' } },
      },
    },
    '/v1/account/limits': {
      get: { operationId: 'getAccountLimits', responses: { default: { description: 'The account limits' } } },
    },
  },
};

function skillFor(operationIds: string[]): SkillOpenApiRef {
  return { id: 'billing', name: 'Billing', description: 'Billing', instructions: '# Billing', operationIds };
}

async function compileOperations(operationIds: string[]) {
  const bundle = await compileSkilledBundleFromOpenApi(billingSpec, [skillFor(operationIds)], {
    bundleId: 'e2e:billing',
    version: '1.0.0',
    serviceId: 'billing',
  });
  return bundle.operations;
}

async function outputSchemaOf(operationId: string): Promise<Record<string, unknown>> {
  const operations = await compileOperations([operationId]);
  return operations[operationId]?.outputSchema as Record<string, unknown>;
}

function accepts(jsonSchema: Record<string, unknown>, answer: unknown): boolean {
  return z.fromJSONSchema(jsonSchema as Parameters<typeof z.fromJSONSchema>[0]).safeParse(answer).success;
}

describe('compileSkilledBundleFromOpenApi', () => {
  describe('the output schema of a response with no body schema', () => {
    it('accepts any answer to a 2xx documented by a description only', async () => {
      const outputSchema = await outputSchemaOf('getAccountPlan');

      expect(outputSchema).toEqual({ description: 'The account plan', 'x-status-code': 200 });
      expect(accepts(outputSchema, JSON_ANSWER)).toBe(true);
      expect(accepts(outputSchema, [JSON_ANSWER])).toBe(true);
    });

    it('accepts any answer to a default response documented by a description only', async () => {
      const outputSchema = await outputSchemaOf('getAccountLimits');

      expect(outputSchema).toEqual({ description: 'The account limits', 'x-status-code': 0 });
      expect(accepts(outputSchema, JSON_ANSWER)).toBe(true);
    });

    it('accepts any answer to a JSON response that names no schema', async () => {
      const outputSchema = await outputSchemaOf('patchInvoice');

      expect(outputSchema).toEqual({});
      expect(accepts(outputSchema, [JSON_ANSWER])).toBe(true);
    });

    it.each([
      ['a 204', 'voidInvoice', 'Voided', 204],
      ['a 205', 'resetInvoice', 'Reset', 205],
      ['a HEAD operation', 'invoiceExists', 'The invoice exists', 200],
    ])('stays bodyless for %s', async (_case, operationId, description, statusCode) => {
      expect(await outputSchemaOf(operationId)).toEqual({ type: 'null', description, 'x-status-code': statusCode });
    });

    it('makes the union of status codes an anyOf, so an answer may fit more than one', async () => {
      const outputSchema = await outputSchemaOf('createInvoice');

      expect(outputSchema).toEqual({
        description: 'Response can be one of multiple status codes',
        anyOf: [
          { description: 'Created', 'x-status-code': 201 },
          {
            ...errorContent['application/json'].schema,
            description: 'Invalid',
            'x-status-code': 400,
            'x-content-type': 'application/json',
          },
        ],
      });
      expect(accepts(outputSchema, { id: 'inv_1' })).toBe(true);
      expect(accepts(outputSchema, { error: 'looks like the 400 body too' })).toBe(true);
    });
  });

  it('records the style and explode of a query parameter in its mapper entry', async () => {
    const operations = await compileOperations(['listInvoices']);

    expect(operations['listInvoices']?.mapper).toEqual([
      { inputKey: 'ids', type: 'query', key: 'ids', required: true, style: 'form', explode: true },
    ]);
  });

  it("keeps an operation's OpenAPI tags and x-frontmcp tags, each once, and no tags for an operation without any", async () => {
    const operations = await compileOperations(['voidInvoice', 'getAccountPlan']);

    expect(operations['voidInvoice']?.tags).toEqual(['invoices', 'destructive', 'irreversible']);
    expect(operations['getAccountPlan']).not.toHaveProperty('tags');
  });

  it('reads only the operations its skills name', async () => {
    const printed = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const get = { operationId: 'getCart', security: [{ missing: [] }], responses: { 200: { description: 'ok' } } };
    const document = { ...billingSpec, paths: { ...billingSpec.paths, '/cart': { get } } };
    const options = { bundleId: 'e2e:billing', version: '1.0.0' };

    const { operations } = await compileSkilledBundleFromOpenApi(document, [skillFor(['listInvoices'])], options);
    expect(Object.keys(operations)).toEqual(['listInvoices']);
    // Nothing is said of `getCart`, which makes no tool
    expect(printed).not.toHaveBeenCalled();
    printed.mockRestore();
  });

  it('builds a bundle the strict bundle schema accepts', async () => {
    const bundle = await compileSkilledBundleFromOpenApi(
      billingSpec,
      [skillFor(['listInvoices', 'getAccountPlan', 'voidInvoice'])],
      {
        bundleId: 'e2e:billing',
        version: '1.0.0',
      },
    );
    const parsed = resolvedBundleSchema.parse(bundle);

    expect(crossValidate(parsed)).toEqual({ ok: true });
  });

  it.each([
    'https://billing.example.com/?tenant=a',
    'https://billing.example.com/v1#top',
    'https://?tenant=a',
    'https://',
    '/v1',
  ])('refuses the server %j of the document, and takes a baseUrl in its place', async (url) => {
    const compile = (baseUrl?: string) =>
      compileSkilledBundleFromOpenApi({ ...billingSpec, servers: [{ url }] }, [skillFor(['listInvoices'])], {
        bundleId: 'e2e:billing',
        version: '1.0.0',
        baseUrl,
      });

    await expect(compile()).rejects.toThrow(
      "the URL of the OpenAPI document's first server has to be an http:// or https:// URL with a host, without a query " +
        'or a fragment. Pass options.baseUrl to use another one.',
    );
    const { services } = await compile('https://proxy.example.com/?url=https://billing.example.com');
    expect(services).toEqual([{ id: 'api', baseUrl: 'https://proxy.example.com/?url=https://billing.example.com' }]);
  });

  it('reads the server of the document without the space around its URL', async () => {
    const servers = [{ url: ' https://billing.example.com/v1\n' }];
    const { services } = await compileSkilledBundleFromOpenApi(
      { ...billingSpec, servers },
      [skillFor(['listInvoices'])],
      { bundleId: 'e2e:billing', version: '1.0.0' },
    );

    expect(services).toEqual([{ id: 'api', baseUrl: 'https://billing.example.com/v1' }]);
  });

  it('says that an operation a skill names may make no tool', async () => {
    const printed = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const get = { operationId: 'getCart', security: [{ missing: [] }], responses: { 200: { description: 'ok' } } };
    const components = { securitySchemes: { key: { type: 'apiKey', in: 'header', name: 'X-Key' } } };

    await expect(
      compileSkilledBundleFromOpenApi(
        { ...billingSpec, components, paths: { '/cart': { get } } },
        [skillFor(['getCart'])],
        {
          bundleId: 'e2e:billing',
          version: '1.0.0',
        },
      ),
    ).rejects.toThrow(
      'operationId "getCart" is referenced by a skill but not defined in the OpenAPI document, or its operation makes no tool',
    );
    expect(printed.mock.calls).toEqual([['Failed to generate tool for GET /cart:', expect.any(String)]]);
    printed.mockRestore();
  });

  it('makes no input of a header that a proxy sets, so the bundle schema takes the operation', async () => {
    const parameters = ['X-Real-IP', 'X-Trace'].map((name) => ({
      name,
      in: 'header',
      required: true,
      schema: { type: 'string' },
    }));
    const get = { operationId: 'getCart', parameters, responses: { 200: { description: 'ok' } } };
    const bundle = await compileSkilledBundleFromOpenApi(
      { ...billingSpec, paths: { '/cart': { get } } },
      [skillFor(['getCart'])],
      { bundleId: 'e2e:billing', version: '1.0.0' },
    );

    expect(bundle.operations['getCart'].mapper).toEqual([expect.objectContaining({ key: 'X-Trace' })]);
    expect(bundle.operations['getCart'].inputSchema).toMatchObject({
      properties: { 'X-Trace': { type: 'string' } },
      required: ['X-Trace'],
    });
    expect(resolvedBundleSchema.safeParse(bundle).success).toBe(true);
  });

  it('takes no operationId that several operations have, also when one of them makes no tool', async () => {
    const printed = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const responses = { 200: { description: 'ok' } };
    const components = { securitySchemes: { key: { type: 'apiKey', in: 'header', name: 'X-Key' } } };
    const get = { operationId: 'getCart', responses };
    const compile = (paths: object, operationIds: string[]) =>
      compileSkilledBundleFromOpenApi({ ...billingSpec, components, paths }, [skillFor(operationIds)], {
        bundleId: 'e2e:billing',
        version: '1.0.0',
      });
    const problem =
      'operationId "getCart" is referenced by a skill, and 2 operations of the OpenAPI document have it ' +
      '(GET /basket, GET /cart). Give each operation an operationId of its own.';

    await expect(compile({ '/basket': { get }, '/cart': { get } }, ['getCart'])).rejects.toThrow(problem);
    const withoutTool = { ...get, security: [{ missing: [] }] };
    await expect(compile({ '/basket': { get }, '/cart': { get: withoutTool } }, ['getCart'])).rejects.toThrow(problem);
    const list = { operationId: 'listCarts', responses };
    const bundle = await compile({ '/basket': { get }, '/cart': { get }, '/carts': { get: list } }, ['listCarts']);
    expect(Object.keys(bundle.operations)).toEqual(['listCarts']);
    printed.mockRestore();
  });

  it('compiles listInvoices and getAccountPlan to the operations the skilled-openapi e2e fixture carries', async () => {
    const operations = await compileOperations(['listInvoices', 'getAccountPlan']);

    expect(operations).toEqual({
      listInvoices: {
        operationId: 'listInvoices',
        serviceId: 'billing',
        httpMethod: 'GET',
        pathTemplate: '/v1/invoices',
        summary: 'List the invoices with the given ids',
        inputSchema: {
          type: 'object',
          properties: {
            ids: {
              type: 'array',
              items: { type: 'string' },
              'x-parameter-location': 'query',
              'x-parameter-style': 'form',
              'x-parameter-explode': true,
            },
          },
          required: ['ids'],
          additionalProperties: false,
        },
        outputSchema: {
          type: 'object',
          properties: { invoices: { type: 'array', items: invoiceSchema } },
          required: ['invoices'],
          'x-status-code': 200,
          description: 'The invoices',
          'x-content-type': 'application/json',
        },
        mapper: [{ inputKey: 'ids', type: 'query', key: 'ids', required: true, style: 'form', explode: true }],
        authBindingRef: 'default',
      },
      getAccountPlan: {
        operationId: 'getAccountPlan',
        serviceId: 'billing',
        httpMethod: 'GET',
        pathTemplate: '/v1/account/plan',
        summary: 'Read the plan the account is on',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        outputSchema: { description: 'The account plan', 'x-status-code': 200 },
        mapper: [],
        authBindingRef: 'default',
      },
    });
  });
});

describe('compileSkilledBundleFromOpenApi: a $ref to another document', () => {
  const PLAN = 'https://schemas.example.com/plan.json';
  const skillFor = (...operationIds: string[]) => [
    { id: 'plans', name: 'plans', description: 'Plans', instructions: 'Read the plan.', operationIds },
  ];
  const json = (schema: object) => ({ 'application/json': { schema } });
  const compile = (operation: object, operationId = 'readPlan') =>
    compileSkilledBundleFromOpenApi(
      {
        openapi: '3.0.3',
        info: { title: 'Plans', version: '1.0.0' },
        paths: {
          '/plan': {
            post: { operationId: 'readPlan', responses: { '200': { description: 'The plan' } }, ...operation },
          },
          '/seats': { get: { operationId: 'readSeats', responses: { '200': { description: 'The seats' } } } },
        },
      },
      skillFor(operationId),
      { bundleId: 'acme:plans', version: '1.0.0', baseUrl: 'https://plans.example.com' },
    );

  it.each([
    ['the schema of the answer', { responses: { '200': { description: 'ok', content: json({ $ref: PLAN }) } } }],
    [
      'a property of the answer',
      { responses: { '200': { description: 'ok', content: json({ properties: { plan: { $ref: PLAN } } }) } } },
    ],
    ['the answer', { responses: { '200': { $ref: PLAN } } }],
    ['the schema of the body', { requestBody: { content: json({ $ref: PLAN }) } }],
  ])(
    'throws for an operation of a skill where %s is one, naming it and the option that reads it',
    async (_what, operation) => {
      await expect(compile(operation)).rejects.toThrow(
        `operationId "readPlan" needs ${PLAN}, and a $ref to another document is not read by default. Pass options.refResolution`,
      );
    },
  );

  it.each(['example', 'examples', 'default', 'enum', 'const'])(
    'compiles an operation whose schemas have a $ref as data, under "%s"',
    async (keyword) => {
      const data = { $id: '1', child: { $ref: '1' } };
      const field = { type: 'object', [keyword]: keyword === 'enum' || keyword === 'examples' ? [data] : data };
      const content = json({ type: 'object', properties: { owner: field } });
      const bundle = await compile({ requestBody: { content }, responses: { '200': { description: 'ok', content } } });

      expect(Object.keys(bundle.operations)).toEqual(['readPlan']);
    },
  );

  it.each(['example', 'default', 'enum', 'const', 'properties'])(
    'throws where one is the schema of a property with the name "%s"',
    async (name) => {
      const content = json({ type: 'object', properties: { [name]: { type: 'array', items: { $ref: PLAN } } } });

      await expect(compile({ requestBody: { content } })).rejects.toThrow(`needs ${PLAN}`);
      await expect(compile({ responses: { '200': { description: 'ok', content } } })).rejects.toThrow(`needs ${PLAN}`);
    },
  );

  it('compiles the other operations of such a document', async () => {
    const bundle = await compile({ requestBody: { content: json({ $ref: PLAN }) } }, 'readSeats');

    expect(Object.keys(bundle.operations)).toEqual(['readSeats']);
  });

  it('compiles an operation whose error answer is one', async () => {
    const bundle = await compile({ responses: { '200': { description: 'ok' }, '404': { $ref: PLAN } } });

    expect(Object.keys(bundle.operations)).toEqual(['readPlan']);
  });
});

describe('compileSkilledBundleFromOpenApi: a schema that is used many times', () => {
  const documentWith = (uses: number) => ({
    openapi: '3.0.3',
    info: { title: 'Plans', version: '1.0.0' },
    paths: {
      '/plans': {
        get: {
          operationId: 'readPlan',
          responses: {
            '200': {
              description: 'ok',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: Object.fromEntries(
                      Array.from({ length: uses }, (_, index) => [
                        `plan${index}`,
                        { $ref: '#/components/schemas/Plan' },
                      ]),
                    ),
                  },
                },
              },
            },
          },
        },
      },
    },
    components: { schemas: { Plan: { type: 'string', description: 'The name of a plan. '.repeat(1_000) } } },
  });
  const compile = (uses: number) =>
    compileSkilledBundleFromOpenApi(
      documentWith(uses),
      [{ id: 'plans', name: 'plans', description: 'Plans.', instructions: '# Plans', operationIds: ['readPlan'] }],
      { bundleId: 'acme:plans', version: '1.0.0', baseUrl: 'https://plans.example.com' },
    );

  it('writes it out for each use, as far as parseOverlay reads the bundle', async () => {
    const bundle = await compile(50);

    expect(parseOverlay({ kind: 'json', content: JSON.stringify(bundle) }).bundleId).toBe('acme:plans');
  });

  it('throws where it would repeat more, as parseOverlay does', async () => {
    await expect(compile(150)).rejects.toThrow(
      'Bundle repeats too much (1 issue(s)): operations.readPlan.outputSchema: its repeated parts come to more than ' +
        '2000000 characters',
    );
  });
});
