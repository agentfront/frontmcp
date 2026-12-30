/**
 * A `$ref` of a tool's input schema that stays unresolved takes any value that fits what stands beside it. The other
 * arguments of the tool are checked, and one line at startup names the places that are not.
 */
import { FrontMcpToolTokens } from '@frontmcp/sdk';

import { withoutUnresolvedRefs } from '../index';
import OpenapiAdapter from '../openapi.adapter';
import type { OpenApiAdapterOptions } from '../openapi.types';
import { createMockLogger } from './fixtures';

type Schema = Record<string, unknown>;

const text = { type: 'string' };
const elsewhere = { $ref: './crm.json#/Customer' };

/** The tool of `POST /orders?mode=…`, whose body has the property `customer` and, required, a `count`. */
async function start(customer: unknown, options: Partial<OpenApiAdapterOptions> = {}) {
  const logger = createMockLogger();
  const adapter = new OpenapiAdapter({
    name: 'shop',
    baseUrl: 'https://api.example.com',
    spec: {
      openapi: '3.1.0',
      info: { title: 'Shop', version: '1.0.0' },
      components: { schemas: { Customer: { type: 'object', properties: { name: text } } } },
      paths: {
        '/orders': {
          post: {
            operationId: 'addOrder',
            parameters: [{ name: 'mode', in: 'query', schema: { enum: ['test', 'live'] } }],
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['count'],
                    properties: { count: { type: 'integer' }, customer },
                    additionalProperties: false,
                  },
                },
              },
            },
            responses: { '200': { description: 'ok' } },
          },
        },
      },
    },
    logger,
    ...options,
  } as unknown as OpenApiAdapterOptions);
  const [tool] = (await adapter.fetch()).tools ?? [];
  const run = (tool as unknown as () => (input: object, context: object) => Promise<unknown>)();
  const warnings = logger.warn.mock.calls.map(([message]) => String(message));
  return {
    metadata: (tool as unknown as Record<symbol, { inputSchema: object; rawInputSchema: { properties: Schema } }>)[
      FrontMcpToolTokens.metadata
    ],
    warnings,
    unchecked: warnings.filter((message) => message.includes('] Arguments are not checked against ')),
    /** The body a call sends, or the message it is refused with. */
    answerTo: async (input: object): Promise<unknown> => {
      const fetched = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}));
      try {
        await run(input, { context: { authInfo: {} } });
        return JSON.parse(String(fetched.mock.calls[0][1]?.body));
      } catch (error) {
        expect(fetched).not.toHaveBeenCalled();
        return (error as Error).message;
      } finally {
        fetched.mockRestore();
      }
    },
  };
}

/** The same tool with an input schema of its own: `customer` as given, and what stands beside the `properties`. */
const startWith = (customer: Schema, beside: Schema = {}, dereference = true) =>
  start(text, {
    loadOptions: { dereference },
    schemaTransforms: {
      input: {
        global: (schema) => ({ ...schema, ...beside, properties: { ...schema.properties, customer } }) as typeof schema,
      },
    },
  });

const lineFor = (...places: string[]): string =>
  `[addOrder] Arguments are not checked against ${places.join(', ')} of the input schema, only by the API`;

describe('a $ref of a tool that stays unresolved', () => {
  it.each<[string, Schema, unknown, string]>([
    ['as an input', elsewhere, { vip: true }, ''],
    ['in an object', { type: 'object', properties: { of: elsewhere } }, { of: 1 }, '/properties/of'],
    ['in a list', { type: 'array', items: elsewhere }, [1, 'a'], '/items'],
    ['at a position of a list', { type: 'array', prefixItems: [text, elsewhere] }, ['a', 1], '/prefixItems/1'],
    ['in an anyOf', { anyOf: [text, elsewhere] }, 1, '/anyOf/1'],
    ['in a oneOf', { oneOf: [text, elsewhere] }, 'a', '/oneOf/1'],
    ['in an allOf', { type: 'object', allOf: [elsewhere] }, { of: 1 }, '/allOf/0'],
    [
      'for the other properties',
      { type: 'object', additionalProperties: elsewhere },
      { a: 1 },
      '/additionalProperties',
    ],
    [
      'for the properties a pattern matches',
      { type: 'object', patternProperties: { '^a/~': elsewhere } },
      { 'a/~': 1 },
      '/patternProperties/^a~1~0',
    ],
  ])('takes any value %s', async (_case, customer, value, place) => {
    const { answerTo, unchecked } = await start(customer);

    expect(unchecked).toEqual([lineFor(`/properties/customer${place}/$ref`)]);
    expect(await answerTo({ mode: 'live', count: 1, customer: value })).toEqual({ count: 1, customer: value });
  });

  it('leaves the other arguments to be checked', async () => {
    const { answerTo, unchecked } = await start(elsewhere);

    expect(unchecked).toEqual([lineFor('/properties/customer/$ref')]);
    expect(await answerTo({ mode: 'other', count: 1 })).toMatch(/^Invalid arguments .*mode: /);
  });

  it.each<[string, Partial<OpenApiAdapterOptions>, Schema]>([
    ['to another document', {}, elsewhere],
    [
      'in the document, with references kept',
      { loadOptions: { dereference: false } },
      { $ref: '#/components/schemas/Customer' },
    ],
    [
      'to nothing, with references kept',
      { loadOptions: { dereference: false } },
      { $ref: '#/components/schemas/Gone' },
    ],
  ])('stays in the schema that clients are shown: %s', async (_case, options, customer) => {
    const { answerTo, metadata, unchecked } = await start(customer, options);

    expect(metadata.rawInputSchema.properties['customer']).toMatchObject(customer);
    expect(metadata.inputSchema).toEqual({});
    expect(unchecked).toEqual([lineFor('/properties/customer/$ref')]);
    expect(await answerTo({ count: 1, customer: 5 })).toEqual({ count: 1, customer: 5 });
  });

  it.each([true, false])('leads into the schema that a transform gives, changed in place: %s', async (isInPlace) => {
    const { answerTo, unchecked } = await start(text, {
      loadOptions: { dereference: false },
      schemaTransforms: {
        input: {
          global: (schema) => {
            const given = isInPlace ? schema : structuredClone(schema);
            const customer = { type: 'array', items: { $ref: '#' } };
            return Object.assign(given, { properties: { ...given.properties, customer } });
          },
        },
      },
    });

    expect(unchecked).toEqual([]);
    expect(await answerTo({ count: 1, customer: [{ count: 'a' }] })).toMatch(/^Invalid arguments .*count: /);
  });

  it('refuses no value for a keyword that says what a value must not be', async () => {
    const without = await start({ not: elsewhere });
    expect(without.unchecked).toEqual([lineFor('/properties/customer/not')]);
    expect(await without.answerTo({ count: 1, customer: 'a' })).toEqual({ count: 1, customer: 'a' });

    const atMostOne = await start({ type: 'array', contains: { type: 'array', items: elsewhere }, maxContains: 1 });
    expect(atMostOne.unchecked).toEqual([
      lineFor('/properties/customer/maxContains', '/properties/customer/contains/items/$ref'),
    ]);
    expect(await atMostOne.answerTo({ count: 1, customer: [[1], [2]] })).toEqual({ count: 1, customer: [[1], [2]] });
  });

  it('is one of the first ten that the line names, up to 100 characters of each', async () => {
    const names = Array.from({ length: 12 }, (_, index) => `p${index}`);
    const few = await start({ type: 'object', properties: Object.fromEntries(names.map((name) => [name, elsewhere])) });
    const long = await start({ type: 'object', properties: { ['p'.repeat(200)]: elsewhere } });

    expect(few.unchecked).toHaveLength(1);
    expect(few.unchecked[0]).toContain('/properties/p9/$ref, and 2 more of the input schema');
    expect(long.unchecked).toEqual([lineFor(`${'/properties/customer/properties/'.padEnd(100, 'p')}...`)]);
  });

  it('is one to # with references kept, where # is not the input of the tool', async () => {
    const schemaTransforms = { output: { global: () => ({ type: 'object' as const }) } };
    const options = { loadOptions: { dereference: false }, schemaTransforms };
    const { answerTo, unchecked } = await start({ type: 'object', properties: { parent: { $ref: '#' } } }, options);
    const input = { count: 1, customer: { parent: { name: 'a' } } };

    expect(unchecked).toEqual([lineFor('/properties/customer/properties/parent/$ref')]);
    expect(await answerTo(input)).toEqual(input);
  });

  it('cannot forge a line of the log with the name of a property', async () => {
    const { unchecked } = await start({ type: 'object', properties: { 'a\nforged': elsewhere } });

    expect(unchecked).toHaveLength(1);
    expect(unchecked[0]).not.toContain('\n');
  });
});

describe('a $ref of a tool to a definition of its schema', () => {
  const node = (ref: string) => ({
    type: 'object',
    properties: { size: { type: 'integer' }, 'a/b': text, child: { $ref: ref } },
  });

  it.each<[string, string, Schema]>([
    ['in $defs', '#/$defs/Node', { $defs: { Node: node('#/$defs/Node') } }],
    ['in definitions, where there are no $defs', '#/$defs/Node', { definitions: { Node: node('#/$defs/Node') } }],
    ['with an escaped name', '#/$defs/a~1b', { $defs: { 'a/b': node('#/$defs/a~1b') } }],
    [
      'of a schema of draft 7',
      '#/definitions/Node',
      { $schema: 'http://json-schema.org/draft-07/schema#', definitions: { Node: node('#/definitions/Node') } },
    ],
  ])('is followed, at every depth: %s', async (_case, $ref, definitions) => {
    const { answerTo, unchecked } = await startWith({ $ref }, definitions);

    expect(unchecked).toEqual([]);
    const nested = (size: unknown) => ({ count: 1, customer: { child: { child: { size } } } });
    expect(await answerTo(nested(3))).toEqual(nested(3));
    expect(await answerTo(nested('big'))).toMatch(/customer\.child\.child\.size: /);
  });

  const toA = { $ref: '#/$defs/A' };
  it.each<[string, string, Schema, string[]]>([
    ['itself', 'A', { A: toA }, ['/$defs/A/$ref']],
    ['another one that leads back', 'A', { A: { $ref: '#/$defs/B' }, B: toA }, ['/$defs/A/$ref', '/$defs/B/$ref']],
    ['itself in an allOf', 'A', { A: { allOf: [toA] } }, ['/$defs/A/allOf/0/$ref']],
    ['itself in a oneOf', 'A', { A: { oneOf: [toA, text] } }, ['/$defs/A/oneOf/0/$ref']],
    ['a part of one', 'A/properties/a', { A: { properties: { a: text } } }, ['/properties/customer/$ref']],
    ['a name with a slash that is not escaped', 'a/b', { 'a/b': text }, ['/properties/customer/$ref']],
    ['a name that is no definition', 'toString', { A: text }, ['/properties/customer/$ref']],
  ])('is left out when it leads to %s', async (_case, name, $defs, places) => {
    const { answerTo, unchecked } = await startWith({ $ref: `#/$defs/${name}` }, { $defs });

    expect(unchecked).toEqual([lineFor(...places)]);
    expect(await answerTo({ count: 1, customer: { any: 1 } })).toEqual({ count: 1, customer: { any: 1 } });
  });

  it('refuses no list for holding too many items of a definition with a $ref left out', async () => {
    const { answerTo, unchecked } = await startWith(
      { type: 'array', contains: toA, maxContains: 1 },
      { $defs: { A: { type: 'array', items: elsewhere } } },
    );

    expect(unchecked).toEqual([lineFor('/properties/customer/maxContains', '/$defs/A/items/$ref')]);
    expect(await answerTo({ count: 1, customer: [[1], [2]] })).toEqual({ count: 1, customer: [[1], [2]] });
  });

  it.each([
    ['', true],
    [', with references kept', false],
  ])('is followed to the whole schema that an option gives%s', async (_case, dereference) => {
    const { answerTo, unchecked } = await startWith({ $ref: '#' }, {}, dereference);

    expect(unchecked).toEqual([]);
    const nested = (count: unknown) => ({ count: 1, customer: { count } });
    expect(await answerTo(nested(2))).toEqual(nested(2));
    expect(await answerTo(nested('two'))).toMatch(/customer\.count: /);
  });

  const itself: Schema = { type: 'object' };
  itself['properties'] = { parent: itself };
  const deep = Array.from({ length: 5_000 }).reduce<Schema>((items) => ({ type: 'array', items }), text);
  it.each([
    ['holds itself', itself],
    ['is nested very deep', deep],
  ])('does not stop the server when an option gives a schema that %s', async (_case, customer) => {
    const { warnings } = await startWith(customer);

    expect(warnings).toEqual([expect.stringContaining('[addOrder] Failed to generate Zod schema')]);
  });
});

describe('withoutUnresolvedRefs', () => {
  const size = { type: 'integer' };

  it.each<[string, Schema, Schema, string[]]>([
    ['keeps what stands beside a $ref', { ...elsewhere, ...text }, text, ['/$ref']],
    [
      'keeps the other properties',
      { type: 'object', properties: { of: elsewhere, size }, required: ['of'] },
      { type: 'object', properties: { of: {}, size }, required: ['of'] },
      ['/properties/of/$ref'],
    ],
    [
      'keeps the other properties of the items of a list',
      { type: 'array', items: { properties: { of: elsewhere, size } }, maxItems: 5 },
      { type: 'array', items: { properties: { of: {}, size } }, maxItems: 5 },
      ['/items/properties/of/$ref'],
    ],
    [
      'names the places by their keywords, with ~ and / escaped',
      { prefixItems: [text, elsewhere], patternProperties: { '^a/~': elsewhere }, $defs: { A: elsewhere } },
      { prefixItems: [text, {}], patternProperties: { '^a/~': {} }, $defs: { A: {} } },
      ['/prefixItems/1/$ref', '/patternProperties/^a~1~0/$ref', '/$defs/A/$ref'],
    ],
    [
      'lets a value match several branches of a oneOf that has one',
      { oneOf: [text, elsewhere], allOf: [size] },
      { anyOf: [text, {}], allOf: [size] },
      ['/oneOf/1/$ref'],
    ],
    [
      'keeps an anyOf and an allOf beside such a oneOf',
      { oneOf: [{ ...elsewhere, maxLength: 1 }], anyOf: [text], allOf: [size] },
      { anyOf: [text], allOf: [size, { anyOf: [{ maxLength: 1 }] }] },
      ['/oneOf/0/$ref'],
    ],
    [
      'keeps a oneOf without one',
      { properties: { of: elsewhere, id: { oneOf: [text, size] } } },
      { properties: { of: {}, id: { oneOf: [text, size] } } },
      ['/properties/of/$ref'],
    ],
    [
      'leaves out a not, and keeps the one that takes nothing',
      { not: { items: elsewhere }, items: { not: text }, additionalItems: { not: {} } },
      { items: {}, additionalItems: { not: {} } },
      ['/not', '/items/not'],
    ],
    [
      'leaves out the maxContains of a contains with one, and keeps another',
      { contains: elsewhere, minContains: 1, maxContains: 2, items: { contains: text, maxContains: 2 } },
      { contains: {}, minContains: 1, items: { contains: text, maxContains: 2 } },
      ['/maxContains', '/contains/$ref'],
    ],
  ])('%s', (_case, schema, kept, places) => {
    const given = structuredClone(schema);
    const { schema: without, unchecked } = withoutUnresolvedRefs(schema);

    expect(without).toEqual(kept);
    expect([...unchecked].sort()).toEqual([...places].sort());
    expect(schema).toEqual(given);
  });

  it('leaves out a $ref to # in a part of a document, and follows it in a whole schema', () => {
    const schema = { properties: { child: { $ref: '#' } } };

    expect(withoutUnresolvedRefs(schema)).toEqual({ schema, unchecked: [] });
    expect(withoutUnresolvedRefs(schema, false)).toEqual({
      schema: { properties: { child: {} } },
      unchecked: ['/properties/child/$ref'],
    });
  });

  it('reads definitions that all refer to each other once', () => {
    const names = Array.from({ length: 80 }, (_, index) => `D${index}`);
    const toOthers = (name: string) => ({
      anyOf: names.filter((other) => other !== name).map((other) => ({ $ref: `#/$defs/${other}` })),
    });
    const $defs = Object.fromEntries(names.map((name) => [name, toOthers(name)]));
    const started = performance.now();

    expect(withoutUnresolvedRefs({ $defs }).unchecked).toHaveLength(80 * 79);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it.each([
    ['', text, []],
    [', beside a $ref left out', elsewhere, ['/properties/customer/$ref']],
  ])('reads definitions with a oneOf each, that hold each other, once%s', (_case, customer, places) => {
    const names = Array.from({ length: 1_500 }, (_, index) => `Block${index}`);
    const block = { properties: { content: { oneOf: [text, { $ref: '#/$defs/Any' }] } } };
    const $defs = {
      Any: { anyOf: names.map((name) => ({ $ref: `#/$defs/${name}` })) },
      ...Object.fromEntries(names.map((name) => [name, structuredClone(block)])),
    };
    const started = performance.now();

    expect(withoutUnresolvedRefs({ properties: { customer }, $defs }).unchecked).toEqual(places);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('gives the schema itself back when it has none', () => {
    const schema = { properties: { a: { $ref: '#/$defs/A' } }, $defs: { A: text } };

    expect(withoutUnresolvedRefs(schema)).toEqual({ schema, unchecked: [] });
    expect(withoutUnresolvedRefs(schema).schema).toBe(schema);
  });

  it('follows a definition to one that another $ref has led to before', () => {
    const properties = { size: { $ref: '#/$defs/Size' }, width: { $ref: '#/$defs/Width' } };
    const $defs = { Size: size, Width: { $ref: '#/$defs/Length' }, Length: { $ref: '#/$defs/Size' } };

    expect(withoutUnresolvedRefs({ properties, $defs }).unchecked).toEqual([]);
  });
});

describe('a keyword of an input schema that is not checked', () => {
  const place = '/properties/customer';
  it.each<[string, Schema, unknown, string[]]>([
    ['not', { type: 'string', maxLength: 3, not: { const: 'x' } }, 'x', ['/not']],
    ['if', { type: 'string', maxLength: 3, if: { const: 'x' }, then: { const: 'y' } }, 'x', ['/if', '/then']],
    [
      'unevaluatedProperties',
      { type: 'object', maxProperties: 1, unevaluatedProperties: false },
      { a: 1 },
      ['/unevaluatedProperties'],
    ],
    [
      'dependentRequired',
      { type: 'object', maxProperties: 1, dependentRequired: { a: ['b'] } },
      { a: 1 },
      ['/dependentRequired'],
    ],
    [
      'in a branch of a oneOf',
      {
        oneOf: [
          { type: 'object', maxProperties: 1, not: { required: ['a'] } },
          { type: 'object', maxProperties: 1 },
        ],
      },
      { a: 1 },
      ['/oneOf/0/not'],
    ],
  ])('is left out by itself: %s', async (_case, customer, value, places) => {
    const { answerTo, unchecked } = await startWith(customer);

    expect(unchecked).toEqual([lineFor(...places.map((keyword) => place + keyword))]);
    expect(await answerTo({ mode: 'live', count: 1, customer: value })).toEqual({ count: 1, customer: value });
    const tooMuch = typeof value === 'string' ? 'long text' : { a: 1, b: 2 };
    expect(await answerTo({ mode: 'live', count: 1, customer: tooMuch })).toMatch(/^Invalid arguments .*customer: /);
    expect(await answerTo({ mode: 'live', count: 'many', customer: value })).toMatch(/^Invalid arguments .*count: /);
  });
});

describe('a pattern with a Unicode escape', () => {
  it.each([
    ['a letter of any language', '^\\p{L}+$', 'Zoë', 'Zoë 1'],
    ['a code point', '^\\u{1F600}$', '\u{1F600}', 'u'],
  ])('takes %s, and refuses another text', async (_case, pattern, name, other) => {
    const { answerTo, unchecked } = await startWith({ oneOf: [{ type: 'string', pattern }, { type: 'integer' }] });

    expect(unchecked).toEqual([]);
    expect(await answerTo({ count: 1, customer: name })).toEqual({ count: 1, customer: name });
    expect(await answerTo({ count: 1, customer: other })).toMatch(/^Invalid arguments /);
  });
});
