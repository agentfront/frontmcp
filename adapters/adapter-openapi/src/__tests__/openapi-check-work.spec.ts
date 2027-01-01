/** The work of a check is counted before the check runs, and a value above the limit is refused. */
import { WorkReader } from '../openapi.check-work';
import { checkValue, compileSchemaCheck } from '../openapi.schema-check';
import { InputSchemaChecks } from '../openapi.schema-parts';

type Json = Record<string, unknown>;

const listOf = <T>(length: number, item: (index: number) => T): T[] =>
  Array.from({ length }, (_, index) => item(index));
const named = (length: number, value: (index: number) => unknown): Json =>
  Object.fromEntries(listOf(length, (index) => [`name${index}`, value(index)]));

const ways: [string, (schema: Json) => ReturnType<typeof compileSchemaCheck>['schema']][] = [
  ['compileSchemaCheck', (schema) => compileSchemaCheck(schema).schema],
  ['InputSchemaChecks', (schema) => new InputSchemaChecks().read(schema)().schema],
];

/** A branch that takes one value, which is not written as a constant alone. */
const ofOne = (value: number) => ({ allOf: [{ const: value }] });

/** Whether the value is refused for the work alone. */
const isTooMuch = (schema: Json, value: unknown, maxSteps?: number): boolean => {
  const checked = checkValue(compileSchemaCheck(schema).schema, value, { maxSteps });
  return !checked.ok && /^too much work to check/.test(checked.problems[0].message);
};

describe.each(ways)('the work of a check by %s', (_way, compile) => {
  const kinds = { type: 'array', items: { anyOf: listOf(50, ofOne) } };
  const check = compile({
    type: 'object',
    properties: { note: { type: 'string' }, kinds, others: kinds },
  });

  it('takes 5,000 items of a union of 50 constants', () => {
    const value = { note: 'a', kinds: listOf(5_000, () => 49) };
    expect(checkValue(check, value)).toEqual({ ok: true, value });
  });

  it('refuses a value above the limit, and names the property that takes the most', () => {
    const value = { note: 'a', kinds: listOf(10, () => 1), others: listOf(50_000, () => 1) };
    expect(checkValue(check, value)).toEqual({
      ok: false,
      isTooMuch: true,
      problems: [
        {
          path: ['others'],
          message:
            'too much work to check: it can take more than 800000 steps, which grow with the items and with the schemas ' +
            'that each item is tried with. A smaller value can be checked',
        },
      ],
    });
  });

  it('takes another limit for a call', () => {
    const value = { kinds: listOf(100, () => 1) };
    expect(checkValue(check, value, { maxSteps: 10_000 }).ok).toBe(true);
    expect(checkValue(check, value, { maxSteps: 1_000 })).toMatchObject({ ok: false, problems: [{ path: ['kinds'] }] });
  });

  it('adds the steps of several checks to one count', () => {
    const count = { steps: 0 };
    checkValue(check, { kinds: [1] }, { count });
    const once = count.steps;
    checkValue(check, { kinds: [1] }, { count });
    expect(once).toBeGreaterThan(50);
    expect(count.steps).toBe(2 * once);
  });
});

describe('the steps of a check', () => {
  it.each<[string, Json, unknown]>([
    ['each name with each pattern', { type: 'object', patternProperties: named(100, () => ({})) }, named(100, () => 1)],
    [
      'each item with each schema of an allOf',
      { type: 'array', items: { allOf: listOf(50, () => ({ type: 'object' })) } },
      listOf(100, () => ({ a: 1 })),
    ],
    [
      'each item with the schema of contains',
      { type: 'array', contains: { anyOf: listOf(50, ofOne) } },
      listOf(300, () => 9),
    ],
    [
      'the parts of a default for each item without a value',
      { type: 'array', items: { type: 'object', properties: { a: { default: listOf(300, () => 1) } } } },
      listOf(300, () => ({})),
    ],
    ['what a union holds of each of its branches', { anyOf: listOf(400, ofOne) }, 1],
    [
      'each pair of long items that have to be unique',
      { type: 'array', uniqueItems: true },
      listOf(120, (i) => `${'a'.repeat(20_000)}${100 + i}`),
    ],
    ['each item that has to be unique', { type: 'array', uniqueItems: true }, listOf(3_000, (i) => i)],
    [
      'each name with the schema of the names',
      { type: 'object', propertyNames: { maxLength: 9 } },
      named(3_000, () => 1),
    ],
    ['the characters that a pattern reads', { type: 'string', pattern: '^a' }, 'a'.repeat(1_000_000)],
    [
      'the characters of a name for each pattern',
      { type: 'object', patternProperties: named(20, () => ({})) },
      { ['a'.repeat(50_000)]: 1 },
    ],
    [
      'the characters of a long text for each listed one',
      { anyOf: listOf(200, (i) => ({ const: `${'a'.repeat(100_000)}${i}` })) },
      `${'a'.repeat(100_000)}1`,
    ],
  ])('count %s', (_what, schema, value) => {
    expect(isTooMuch(schema, value, 12_000)).toBe(true);
    expect(isTooMuch(schema, value)).toBe(false);
  });

  it('count the default of a place for each list that has no item there', () => {
    const items = { type: 'array', prefixItems: [{ type: 'array', default: listOf(1_000, () => 1) }] };
    const schema = { type: 'array', items };
    expect(
      isTooMuch(
        schema,
        listOf(100, () => []),
        12_000,
      ),
    ).toBe(true);
    expect(
      isTooMuch(
        schema,
        listOf(100, () => [[1]]),
        12_000,
      ),
    ).toBe(false);
  });

  it('count the default of a required name that no property declares', () => {
    const { schema } = new InputSchemaChecks().read({
      type: 'object',
      required: ['a', 'b'],
      additionalProperties: { type: 'array', default: listOf(1_000, () => 1) },
    })();
    expect(checkValue(schema, {}, { maxSteps: 900 })).toMatchObject({ ok: false, isTooMuch: true });
    expect(checkValue(schema, { a: [], b: [] }, { maxSteps: 900 })).toMatchObject({ ok: true });
  });

  it('count a schema that refers to itself for the parts that a value has', () => {
    const tree = {
      type: 'object',
      properties: { children: { type: 'array', items: { anyOf: [{ $ref: '#' }, { type: 'null' }] } } },
    };
    const value = { children: listOf(100, () => ({ children: [null, { children: [] }] })) };
    expect(isTooMuch(tree, value)).toBe(false);
    expect(isTooMuch(tree, value, 1_000)).toBe(true);
  });

  it('are not counted for a schema that only leads back to itself', () => {
    expect(
      isTooMuch({ $ref: '#/$defs/a', $defs: { a: { anyOf: [{ $ref: '#/$defs/a' }, { type: 'string' }] } } }, 1),
    ).toBe(false);
  });
});

describe('WorkReader', () => {
  it('reads a schema with 150,000 schemas in allOf', () => {
    const stepsOf = (parts: number) =>
      new WorkReader({}).read({ allOf: listOf(parts, () => ({})) }).countFor('a', 10_000_000).steps;
    expect(stepsOf(150_000)).toBeGreaterThan(stepsOf(100));
  });
});
