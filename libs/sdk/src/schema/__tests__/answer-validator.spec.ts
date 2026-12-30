/**
 * The check of an answer with the output schema of its tool ends at a number of reads. An answer above it is passed on,
 * and one line says so.
 */
import { createMockLogger } from '../../__test-utils__/fixtures/flow.fixtures';
import type { FrontMcpLogger } from '../../common';
import { answerValidator } from '../answer-validator';

type Json = Record<string, unknown>;

const LIMIT_LINE =
  'The remote app "shop" has a tool whose answers are not checked with its output schema: ' +
  'checking them takes more reads than the limit of a check';

const listOf = <Item>(length: number, item: (index: number) => Item): Item[] =>
  Array.from({ length }, (_, index) => item(index));

function nested(levels: number): Json {
  let value: Json = {};
  for (let level = 0; level < levels; level += 1) value = { inner: value };
  return value;
}

const folder = (kind: string) => ({
  type: 'object',
  required: ['kind'],
  properties: { kind: { const: kind }, inner: { $ref: '#/$defs/folder' } },
});
const folders = { $defs: { folder: { anyOf: [folder('a'), folder('b')] } }, $ref: '#/$defs/folder' };
const inList = (schema: Json) => ({ properties: { list: { type: 'array', ...schema } } });
const similar = (first: number) => [first, ...listOf(1_000, () => 0)];

describe('answerValidator', () => {
  let logger: FrontMcpLogger;
  const warnings = () => jest.mocked(logger.warn).mock.calls.map(([line]) => line);

  async function check(schema: Json, value: unknown) {
    const validator = await answerValidator('The remote app "shop"', logger);
    return validator.getValidator({ type: 'object', ...schema } as never)(value);
  }

  beforeEach(() => {
    logger = createMockLogger();
  });

  const ABOVE_THE_LIMIT: [string, Json, () => unknown][] = [
    ['unions in each other', folders, () => nested(60)],
    [
      'items that are compared with each other',
      inList({ uniqueItems: true }),
      () => ({ list: listOf(20_000, (id) => ({ list: listOf(20, () => 0), id })) }),
    ],
    [
      'values that are compared with long lists',
      inList({ items: { enum: listOf(1_000, (index) => similar(index + 1)) } }),
      () => ({ list: listOf(5_000, () => similar(0)) }),
    ],
    [
      'names that are compared with many patterns',
      { patternProperties: Object.fromEntries(listOf(500, (index) => [`^b${index}`, {}])) },
      () => Object.fromEntries(listOf(20_000, (index) => [`a${index}`, 1])),
    ],
    [
      'many items that break a schema of their own',
      { $defs: { price: { type: 'integer', minimum: 1 } }, ...inList({ items: { $ref: '#/$defs/price' } }) },
      () => ({ list: listOf(200_000, () => 'free') }),
    ],
    [
      'the schema of JSON Schema, for many parts of a value',
      { allOf: listOf(500, () => ({ $ref: 'http://json-schema.org/draft-07/schema#' })) },
      () => ({ allOf: listOf(10_000, () => ({ type: 'string' })) }),
    ],
    [
      'more levels than a check can follow',
      { $defs: { any: { properties: { inner: { $ref: '#/$defs/any' } } } }, $ref: '#/$defs/any' },
      () => nested(100_000),
    ],
  ];

  it.each(ABOVE_THE_LIMIT)('passes on an answer with %s, and says so once', async (_name, schema, answer) => {
    const validator = await answerValidator('The remote app "shop"', logger);
    const checkAnswer = validator.getValidator({ type: 'object', ...schema } as never);
    const value = answer();

    expect(checkAnswer(value)).toEqual({ valid: true, data: value, errorMessage: undefined });
    expect(checkAnswer(value).valid).toBe(true);
    expect(warnings()).toEqual([LIMIT_LINE]);
    expect(checkAnswer('a text').valid).toBe(false);
  });

  it('checks large answers to their end', async () => {
    const row = {
      type: 'object',
      required: ['id', 'name'],
      additionalProperties: false,
      properties: { id: { type: 'integer' }, name: { type: 'string', minLength: 1 }, tags: { type: 'array' } },
    };
    const schema = { $defs: { row }, ...inList({ items: { anyOf: [{ $ref: '#/$defs/row' }, { type: 'null' }] } }) };
    const rows = listOf(50_000, (id) => ({ id, name: `Row ${id}`, tags: [] }));

    expect((await check(schema, { list: rows })).valid).toBe(true);
    const broken = await check(schema, { list: [...rows, { id: 'last', name: 'Row' }] });
    expect(broken).toMatchObject({
      valid: false,
      errorMessage: expect.stringContaining('data/list/50000/id must be integer'),
    });
    expect(warnings()).toEqual([]);
  });

  it('finds equal items in a list of a thousand objects', async () => {
    const list = listOf(1_000, (id) => ({ id, name: 'Row', size: 1 }));

    expect((await check(inList({ uniqueItems: true }), { list })).valid).toBe(true);
    expect((await check(inList({ uniqueItems: true }), { list: [...list, list[3]] })).valid).toBe(false);
    expect(warnings()).toEqual([]);
  });

  it('checks a long url', async () => {
    const schema = { properties: { link: { type: 'string', format: 'url' } } };

    expect((await check(schema, { link: `https://name:word@shop.test/${'a'.repeat(50_000)}` })).valid).toBe(true);
    expect((await check(schema, { link: `http://${':'.repeat(50_000)}` })).valid).toBe(false);
    expect((await check(schema, { link: 'shop' })).valid).toBe(false);
    expect(warnings()).toEqual([]);
  });

  it('names the first hundred problems of an answer', async () => {
    const { errorMessage = '' } = await check(inList({ items: { type: 'string' } }), { list: listOf(500, () => 1) });

    expect(errorMessage.split(', ')).toHaveLength(100);
    expect(errorMessage).toMatch(/^data\/list\/0 must be string, /);
  });

  it('answers at once for a schema with $async', async () => {
    const schema = { $async: true, properties: { total: { type: 'integer' } } };

    expect((await check(schema, { total: 'three' })).valid).toBe(false);
    expect((await check(schema, { total: 3 })).valid).toBe(true);
  });

  it.each<[string, Json, string]>([
    ['cannot be compiled', { properties: { total: { type: 'money' } } }, 'type must be JSONType or JSONType[]: money'],
    ['has a pattern that is none', { properties: { total: { pattern: '(' } } }, 'Invalid regular expression'],
  ])('passes on the answers for a schema that %s, and says why', async (_name, schema, reason) => {
    expect((await check(schema, { total: 'three' })).valid).toBe(true);
    expect(warnings()).toEqual([expect.stringContaining(`are not checked with its output schema: ${reason}`)]);
  });
});
