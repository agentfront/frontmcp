import {
  matchLimitCheck,
  MAX_MATCH_STEPS,
  schemaWithoutPatterns,
  uncountedKeywordIn,
  type UnmatchedText,
} from '../match-limit';

type Json = Record<string, unknown>;

const SLOW = '[a-z]+@';
const long = 'a'.repeat(12_000);

const firstUnmatched = (schema: unknown, value: unknown): UnmatchedText | undefined => {
  const check = matchLimitCheck(schema, 'ajv');
  if (!check) throw new Error('The schema has no limit');
  return check(value);
};

describe('matchLimitCheck', () => {
  it.each<[string, unknown]>([
    ['no pattern', { type: 'object', properties: { a: { type: 'string' } } }],
    ['only linear patterns', { patternProperties: { '^x-': { pattern: '^[a-z]*$' } } }],
    ['a pattern that is not one', { pattern: '(' }],
    ['no schema', true],
    ['nothing', undefined],
  ])('has nothing to check for a schema with %s', (_name, schema) => {
    expect(matchLimitCheck(schema)).toBeUndefined();
  });

  it('counts a pattern with the flags it is matched with', () => {
    const schema = { pattern: SLOW };
    const capitals = long.toUpperCase();
    const checkWith = (...flags: string[]) => matchLimitCheck(schema, 'zod', new Map([[SLOW, new Set(flags)]]));

    expect(matchLimitCheck(schema, 'zod')?.(capitals)).toBeUndefined();
    expect(checkWith('')?.(capitals)).toBeUndefined();
    for (const flags of [['i'], ['', 'i'], ['giv']]) expect(checkWith(...flags)?.(capitals)?.path).toEqual([]);

    const onlyWithV = `${SLOW}[[0-9]--[5]]`;
    const check = matchLimitCheck({ pattern: onlyWithV }, 'zod', new Map([[onlyWithV, new Set(['v'])]]));
    expect(check?.(long)?.path).toEqual([]);
  });

  it('says what is too long, how long it is and what the limit is', () => {
    const schema = { properties: { to: { items: { pattern: SLOW } } } };

    expect(MAX_MATCH_STEPS).toBe(200_000_000);
    expect(firstUnmatched(schema, { to: ['a@', long] })).toEqual({
      path: ['to', 1],
      message:
        'a text of 12000 characters is not matched with the pattern [a-z]+@: ' +
        'that can take more steps than the 200000000 that all texts of one call can take',
      pattern: { pattern: SLOW, path: '/properties/to/items' },
    });
    expect(firstUnmatched({ patternProperties: { [SLOW]: {} } }, { [long]: 1 })).toEqual({
      path: [],
      pattern: { pattern: SLOW, path: '' },
      message: expect.stringMatching(
        /^a property name of 12000 characters is not matched with the pattern \[a-z\]\+@: /,
      ),
    });
  });

  it('says so where the maxLength beside the pattern is shorter', () => {
    expect(firstUnmatched({ pattern: SLOW, maxLength: 50 }, long)).toMatchObject({
      path: [],
      message: 'a text of 12000 characters is longer than its maxLength of 50',
    });
    // Another branch can take it, so what is not too long to be matched is left to the validator
    expect(firstUnmatched({ anyOf: [{ pattern: SLOW, maxLength: 5 }, {}] }, 'a'.repeat(6))).toBeUndefined();
  });

  it('names the pattern for a property name, whatever maxLength the object has', () => {
    const schema = { pattern: SLOW, maxLength: 3, patternProperties: { [SLOW]: {} } };

    expect(firstUnmatched(schema, { [long]: 1 })?.message).toMatch(
      /^a property name of 12000 characters is not matched with the pattern /,
    );
    expect(firstUnmatched({ propertyNames: { pattern: SLOW, maxLength: 3 } }, { [long]: 1 })?.message).toBe(
      'a property name of 12000 characters is longer than its maxLength of 3',
    );
  });

  it('says where the pattern is of two that are alike, and the first place where that is not known', () => {
    const schema = { properties: { a: { pattern: SLOW }, 'b/c': { items: { pattern: SLOW } } } };

    expect(firstUnmatched(schema, { 'b/c': [long] })?.pattern?.path).toBe('/properties/b~1c/items');
    const inDefault = { ...schema, default: { pattern: SLOW }, $ref: '#/default' };
    expect(firstUnmatched(inDefault, long)?.pattern?.path).toBe('/properties/a');
  });

  it('counts an emoji as one character', () => {
    expect(firstUnmatched({ pattern: '\u{1f408}+$' }, `${'\u{1f408}'.repeat(12_000)}!`)?.message).toMatch(
      /^a text of 12001 characters /,
    );
  });

  describe('for a pattern that can take a text in more than one way', () => {
    it.each<[string, string, string]>([
      ['a list, whatever its length', '^[^,]+(,\\s*[^,]+)*$', Array(5_000).fill('item').join(', ')],
      ['words', '^(\\w+\\s?)*$', 'word '.repeat(5_000)],
      ['30,000 digits', '^-?\\d*\\.?\\d*$', '1'.repeat(30_000)],
      ['a short text without a match', '^([^,]+,?)+$', 'a,b,,'],
      ['a text that leaves few ways', '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$', `${'a.'.repeat(5_000)}b@example.com`],
      ['10,000 characters that are searched for nothing', SLOW, 'a'.repeat(10_000)],
      ['100,000 with a match at once', SLOW, `${'a'.repeat(100_000)}@`],
      ['a million characters of prose', 'x[^.]*y', 'the quick brown fox jumps. '.repeat(37_000)],
    ])('takes %s', (_name, pattern, text) => {
      expect(firstUnmatched({ pattern }, text)).toBeUndefined();
    });

    it.each<[string, string, string]>([
      ['words that end otherwise', '^(\\w+\\s?)*$', `${'word '.repeat(20)}!`],
      ['a list that does', '^[^,]+(,\\s*[^,]+)*$', `${Array(40).fill('item').join(', ')},`],
      ['digits that do', '^(?:\\w|\\d)*$', `${'1'.repeat(40)}!`],
      ['12,000 characters that are searched for nothing', SLOW, long],
      ['any text, where the pattern is too big to count', '^(?:(?:(?:a?){90}){90}){90}$', 'a'],
      // One character for a class of letters with the flag `u`, five without it
      ['letters that are slow without the flag `u`', '^(?:[\\p{L}]|[\\p{N}]|\\s)+$', `${'p'.repeat(40)}!`],
      ['pairs of surrogates that are', '^(?:.|..)*!$', '\u{1f408}'.repeat(20)],
    ])('refuses %s', (_name, pattern, text) => {
      expect(firstUnmatched({ pattern }, text)).toMatchObject({ path: [], message: expect.stringContaining(pattern) });
    });
  });

  describe('the sum of all texts of a value', () => {
    const list = { properties: { to: { items: { pattern: SLOW } }, cc: { items: { pattern: 'x+@' } } } };
    const texts = (count: number, length: number, char = 'a') =>
      Array.from({ length: count }, () => char.repeat(length));

    it('takes ninety texts of 1,100 characters, and not two hundred', () => {
      expect(firstUnmatched(list, { to: texts(90, 1_100) })).toBeUndefined();
      expect(firstUnmatched(list, { to: texts(200, 1_100) })?.path).toEqual(['to', expect.any(Number)]);
    });

    it('takes the first match for ten, as V8 does, and no other', () => {
      expect(firstUnmatched(list, { to: texts(10_000, 100) })).toBeUndefined();
      expect(firstUnmatched(list, { to: texts(11_000, 100) })?.path).toEqual(['to', expect.any(Number)]);
    });

    it('adds only the difference for each longer text, also for a pattern that can be read in two ways', () => {
      const longer = Array.from({ length: 400 }, (_, index) => 'a'.repeat(index + 1));

      expect(firstUnmatched({ items: { pattern: '[\\p{L}]+@' } }, longer)).toBeUndefined();
    });

    it('is one for all patterns and places, and starts again with each value', () => {
      const check = matchLimitCheck(list);
      const half = { to: texts(1, 7_000), cc: texts(1, 7_000, 'x') };

      expect(check?.(half)).toBeUndefined();
      expect(check?.(half)).toBeUndefined();
      expect(check?.({ to: texts(1, 9_000), cc: texts(1, 9_000, 'x') })?.path).toEqual([expect.any(String), 0]);
    });

    it('does not count what a linear pattern takes', () => {
      const schema = { properties: { ...list.properties, body: { pattern: '^[a-z]*$' }, note: { type: 'string' } } };

      expect(
        firstUnmatched(schema, { body: 'a'.repeat(1_000_000), note: 'a'.repeat(1_000_000), to: ['a@'] }),
      ).toBeUndefined();
    });
  });

  it('counts the steps of a pattern once for all branches of a union that have it', () => {
    const pattern = '^[a-z0-9]+(-[a-z0-9]+)*-?[a-z0-9]*[a-z]+$';
    const unionOf = (branches: number) => ({
      anyOf: Array.from({ length: branches }, (_, id) => ({ pattern, title: `${id}` })),
    });
    const text = 'abcde-'.repeat(3_000) + 'a';

    expect(matchLimitCheck(unionOf(1_000))?.(text)).toBeUndefined();
    expect(matchLimitCheck(unionOf(100_000))?.(text)).toMatchObject({
      path: [],
      pattern: { pattern, path: '/anyOf/0' },
    });
  });

  describe('counts a text as often as a validator reaches its schema', () => {
    const text = { pattern: SLOW };
    const branches = (schema: unknown, count = 30) => Array.from({ length: count }, () => schema);
    const three = 'a'.repeat(3_000);

    it.each<[string, Json]>([
      ['by a reference', { $defs: { text }, anyOf: branches({ $ref: '#/$defs/text' }) }],
      ['as one object', { oneOf: branches(text) }],
      [
        'on two levels',
        { $defs: { text, six: { anyOf: branches(text, 6) } }, allOf: branches({ $ref: '#/$defs/six' }, 5) },
      ],
      ['by itself and beside others', { ...text, allOf: branches(text, 29) }],
    ])('30 times %s', (_name, schema) => {
      expect(firstUnmatched(text, three)).toBeUndefined();
      expect(firstUnmatched(schema, 'a'.repeat(2_000))).toBeUndefined();
      expect(firstUnmatched(schema, three)?.path).toEqual([]);
    });

    it.each<[string, Json, (text: string) => unknown]>([
      ['a property', { properties: { a: text } }, (value) => ({ a: value })],
      ['a property name', { propertyNames: text }, (value) => ({ [value]: 1 })],
      ['a name of patternProperties', { patternProperties: { [SLOW]: {} } }, (value) => ({ [value]: 1 })],
      ['another property', { additionalProperties: text }, (value) => ({ a: value })],
      ['an item', { items: text }, (value) => [value]],
      ['the first item', { prefixItems: [text] }, (value) => [value]],
    ])('in every branch that has %s', (_name, schema, valueOf) => {
      expect(firstUnmatched(schema, valueOf(three))).toBeUndefined();
      expect(firstUnmatched({ anyOf: branches(schema) }, valueOf(three))).toBeDefined();
    });

    it('in a loop as often as its stack can take', () => {
      const loop = { $defs: { a: { anyOf: [text, { $ref: '#/$defs/a' }] } }, $ref: '#/$defs/a' };

      expect(firstUnmatched(loop, 'a'.repeat(50))).toBeUndefined();
      expect(firstUnmatched(loop, 'a'.repeat(500))?.path).toEqual([]);
    });

    it('in a tree, where each level brings all branches again', () => {
      const node = (kind: string) => ({ properties: { kind: { const: kind }, next: { $ref: '#' }, id: text } });
      const tree = (depth: number): Json => (depth === 0 ? {} : { kind: 'c', id: 'a@', next: tree(depth - 1) });
      const schema = { anyOf: ['a', 'b', 'c'].map(node) };

      expect(firstUnmatched(schema, tree(10))).toBeUndefined();
      expect(firstUnmatched(schema, tree(20))?.path.at(-1)).toBe('id');
    });

    it('as an item of a tuple too, for a validator that goes on with `items` there', () => {
      const tuple = { prefixItems: [{ type: 'number' }, {}], items: text };

      expect(firstUnmatched(tuple, [long, 1])).toBeUndefined();
      expect(matchLimitCheck(tuple, 'zod')?.([long, 1])).toBeUndefined();
      expect(matchLimitCheck(tuple, 'cfworker')?.([long, 1])?.path).toEqual([0]);
      expect(matchLimitCheck(tuple)?.([long, 1])?.path).toEqual([0]);
      expect(matchLimitCheck({ ...tuple, items: {}, contains: text }, 'cfworker')?.(['a', 1])).toBeUndefined();
    });
  });

  describe('finds the pattern of a text', () => {
    const text = { pattern: SLOW };
    const reference = { $ref: '#/$defs/text' };
    const $defs = { text };

    it.each<[string, Json, unknown, (string | number)[]]>([
      ['properties', { properties: { a: text } }, { a: long }, ['a']],
      ['patternProperties', { patternProperties: { '^a': text } }, { ab: long }, ['ab']],
      ['additionalProperties', { properties: { b: {} }, additionalProperties: text }, { b: long, a: long }, ['a']],
      ['unevaluatedProperties', { unevaluatedProperties: text }, { a: long }, ['a']],
      ['propertyNames', { propertyNames: text }, { [long]: 1 }, []],
      ['items', { items: text }, [1, long], [1]],
      ['prefixItems', { prefixItems: [{}, text] }, [long, long], [1]],
      ['items after prefixItems', { prefixItems: [{}], items: text }, [long, long], [1]],
      ['a list of items', { items: [{}, text] }, [long, long], [1]],
      ['additionalItems', { items: [{}], additionalItems: text }, [long, long], [1]],
      ['contains', { contains: text }, [long], [0]],
      ['unevaluatedItems', { unevaluatedItems: text }, [long], [0]],
      ['allOf', { allOf: [{}, text] }, long, []],
      ['anyOf', { anyOf: [{ type: 'number' }, text] }, long, []],
      ['oneOf', { oneOf: [text] }, long, []],
      ['not', { not: text }, long, []],
      ['if', { if: text }, long, []],
      ['then', { then: text }, long, []],
      ['else', { else: text }, long, []],
      ['dependentSchemas', { dependentSchemas: { b: { properties: { a: text } } } }, { a: long }, ['a']],
      ['dependencies', { dependencies: { b: { properties: { a: text } }, c: ['b'] } }, { a: long }, ['a']],
      ['$ref', { $defs, properties: { a: { allOf: [reference] } } }, { a: long }, ['a']],
      ['an escaped $ref', { $defs: { 'a/b~c': text }, $ref: '#/$defs/a~1b~0c' }, long, []],
      [
        'an $id that is a name',
        { $defs: { text: { ...text, $id: 'T0' } }, properties: { a: { $ref: 'T0' } } },
        { a: long },
        ['a'],
      ],
      [
        'a schema of itself',
        { properties: { a: text, next: { $ref: '#' } } },
        { next: { next: { a: long } } },
        ['next', 'next', 'a'],
      ],
      [
        'a schema that is always itself',
        { $defs: { a: { anyOf: [{ $ref: '#/$defs/a' }, text] } }, $ref: '#/$defs/a' },
        long,
        [],
      ],
      ['a list in a list', { items: { items: text } }, [[], ['a', long]], [1, 1]],
      // The first is a letter with the flag `u` only, so validators do not agree on what the name is
      ['a name that some validators match', { patternProperties: { '^\\p{L}$': text } }, { é: long }, ['é']],
      [
        'a name that others do not',
        { patternProperties: { '^\\p{L}$': {} }, additionalProperties: text },
        { é: long },
        ['é'],
      ],
    ])('under %s', (_name, schema, value, path) => {
      expect(firstUnmatched(schema, value)?.path).toEqual(path);
    });

    it.each<[string, Json, unknown]>([
      ['a property beside it', { properties: { a: text, b: {} } }, { b: long, c: long }],
      ['a name no pattern of patternProperties takes', { patternProperties: { '^a': text } }, { b: long }],
      [
        'a property patternProperties takes',
        { patternProperties: { '^b': {} }, additionalProperties: text },
        { b: long },
      ],
      ['an item before it', { prefixItems: [{}, text] }, [long]],
      [
        'a property that is only named like it',
        { properties: { pattern: text, a: {} } },
        { a: long, constructor: long },
      ],
      ['a definition nothing refers to', { $defs }, long],
      ['a value that is no text', { properties: { a: text } }, { a: { a: long } }],
    ])('and no other text: %s', (_name, schema, value) => {
      expect(firstUnmatched(schema, value)).toBeUndefined();
    });

    it('takes a constant or an example with a pattern for data', () => {
      expect(firstUnmatched({ properties: { a: text, b: { const: { pattern: SLOW } } } }, { b: long })).toBeUndefined();
    });
  });

  describe('reads each part of a value once', () => {
    // Of the processor, so that other work on the machine does not count
    const started = () => {
      const start = process.cpuUsage();
      return () => process.cpuUsage(start).user / 1000;
    };

    it('in a tree whose branches all have the same children', () => {
      const node = (kind: string) => ({
        properties: { kind: { const: kind }, next: { $ref: '#' }, id: { pattern: SLOW } },
      });
      const schema = { anyOf: ['a', 'b', 'c'].map(node) };
      let value: Json = { id: 'a@' };
      for (let depth = 0; depth < 5_000; depth++) value = { kind: 'c', next: value };
      const time = started();

      expect(firstUnmatched(schema, value)?.path).toHaveLength(5_001);
      expect(time()).toBeLessThan(10_000);
    });

    it('in lists nested deeper than calls can be, and says where', () => {
      const depth = 20_000;
      const value = JSON.parse(`${'['.repeat(depth)}"${long}"${']'.repeat(depth)}`);
      const time = started();

      expect(firstUnmatched({ anyOf: [{ items: { $ref: '#' } }, { pattern: SLOW }] }, value)?.path).toHaveLength(depth);
      expect(time()).toBeLessThan(15_000);
    });

    it('of an object that holds itself, unless a schema comes back to it', () => {
      const value: Json = { a: 'a@', b: long };
      Object.assign(value, { self: value, list: [value] });
      const a = { a: { pattern: SLOW } };
      const message = 'the value holds itself, so its texts are not matched with their patterns';

      expect(firstUnmatched({ properties: { ...a, self: { $ref: '#' } } }, value)).toEqual({ path: ['self'], message });
      const inList = { properties: { ...a, list: { items: { $ref: '#' } } } };
      expect(firstUnmatched(inList, value)).toEqual({ path: ['list', 0], message });
      expect(firstUnmatched({ properties: { self: { properties: a } } }, value)).toBeUndefined();
      const b = { b: { pattern: SLOW } };
      expect(firstUnmatched({ properties: { ...a, self: { properties: b } } }, value)?.path).toEqual(['self', 'b']);
    });

    it('of an object that stands in a value twice, beside itself and deeper', () => {
      const schema = { properties: { left: { $ref: '#' }, right: { $ref: '#' }, a: { pattern: SLOW } } };
      const twice = { a: 'a@' };

      expect(firstUnmatched(schema, { left: twice, right: { left: twice } })).toBeUndefined();
      const path = ['right', 'a'];
      expect(firstUnmatched(schema, { left: twice, right: { left: twice, a: long } })?.path).toEqual(path);
    });

    it('until that takes as many steps as the texts can', () => {
      let tree: Json = {};
      for (let depth = 0; depth < 24; depth++) tree = { left: tree, right: tree };
      // Its first text leaves few steps for the rest
      const value = { first: 'a'.repeat(11_000), left: tree, right: tree };

      expect(firstUnmatched({ additionalProperties: { $ref: '#' }, pattern: SLOW }, value)).toEqual({
        path: expect.any(Array),
        message:
          'the texts from here on are not matched with their patterns: ' +
          'to find them can take more steps than the 200000000 that all texts of one call can take',
      });
    });
  });
});

describe('matchLimitCheck, for a schema with a keyword that is not followed', () => {
  const properties = { name: { pattern: SLOW } };
  const schemas: [string, string, Json][] = [
    ['$recursiveRef', '/$defs/a', { $defs: { a: { $recursiveRef: '#' } }, not: { $ref: '#/$defs/a' }, properties }],
    ['$dynamicRef', '/items', { items: { $dynamicRef: '#a' }, properties }],
    ['$ref', '/items', { items: { $ref: 'https://example.com/other' }, properties }],
    ['$ref', '/', { $ref: '#/$defs/other', properties }],
  ];

  it.each(schemas)('refuses every value, and names the %s at %s', (keyword, path, schema) => {
    expect(matchLimitCheck(schema)?.({ name: 'ab' })).toEqual({
      path: [],
      message:
        'its texts are not matched with the patterns of its schema: they are not counted where that has ' +
        `${keyword} at ${path}`,
    });
    expect(uncountedKeywordIn(schema)).toEqual({ keyword, path: path === '/' ? '' : path });
  });

  it('follows a $ref for Zod to the end of a definition only, and reads no $id or anchor for it', () => {
    const forZod = (schema: Json) => matchLimitCheck(schema, 'zod');
    const $defs = { name: { $id: 'https://example.com/name', $anchor: 'name', pattern: SLOW, not: { $id: '#/a' } } };

    expect(forZod({ $defs, $ref: '#/$defs/name' })?.('ab')).toBeUndefined();
    expect(forZod({ $defs, $ref: '#/$defs/name' })?.(long)?.message).toContain('is not matched with the pattern');
    for (const $ref of ['#/$defs/name/not', '#/$defs/n%61me', '#/items', 'name']) {
      expect(forZod({ $defs, items: {}, $ref })?.('ab')?.message).toContain('$ref at /');
    }
  });

  it.each<[string, Json]>([
    ['examples', { examples: [{ pattern: SLOW }] }],
    ['an example', { example: { pattern: SLOW } }],
    ['a default', { default: { pattern: SLOW } }],
  ])('has no limit for a $dynamicRef where only %s has such a pattern, and no $ref leads there', (_name, values) => {
    const schema = { items: { $dynamicRef: '#a' }, ...values };
    const [at] = Object.keys(values).map((keyword) => (keyword === 'examples' ? '#/examples/0' : `#/${keyword}`));

    expect(matchLimitCheck(schema)).toBeUndefined();
    expect(uncountedKeywordIn({ ...schema, not: { $ref: at } }, 'ajv')).toEqual({
      keyword: '$dynamicRef',
      path: '/items',
    });
  });

  it.each<[string, Json]>([
    ['a definition', { $defs: { a: { $dynamicAnchor: 'a', pattern: SLOW } } }],
    ['a keyword of your own', { 'x-form': { a: { $dynamicAnchor: 'a', pattern: SLOW } } }],
  ])('refuses every value for a $dynamicRef beside %s with such a pattern', (_name, keywords) => {
    expect(uncountedKeywordIn({ items: { $dynamicRef: '#a' }, ...keywords })).toEqual({
      keyword: '$dynamicRef',
      path: '/items',
    });
  });

  it.each(schemas)('has no limit without such a pattern, beside the %s at %s', (_keyword, _path, schema) => {
    const free = { ...schema, properties: { name: { pattern: '^[a-z]+$' } } };

    expect(matchLimitCheck(free)).toBeUndefined();
    expect(uncountedKeywordIn(free)).toBeUndefined();
  });
});

describe('matchLimitCheck, for a value in a schema', () => {
  const value = { $id: 'free', pattern: SLOW };

  it.each<[string, Json]>([
    ['examples', { examples: [value] }],
    ['the example of an OpenAPI document', { example: value }],
    ['a default', { default: value }],
    ['a const', { anyOf: [{ const: value }, {}] }],
    ['an enum', { anyOf: [{ enum: [value] }, {}] }],
  ])('reads %s as no schema', (_name, keywords) => {
    const $defs = { free: { type: 'string' }, mail: { pattern: SLOW } };
    const properties = { text: { $ref: '#/$defs/free' }, mail: { $ref: '#/$defs/mail' } };
    const check = matchLimitCheck({ $defs, properties, ...keywords });

    expect(check?.({ text: long })).toBeUndefined();
    expect(check?.({ mail: long })?.path).toEqual(['mail']);
  });

  it.each<[string, Json]>([
    ['a GeoJSON feature', { type: 'Feature', properties: { id: 'way/1' } }],
    ['a list of properties', { properties: ['a'], pattern: ['*.ts'] }],
    ['a reference', { $ref: './user.json', $anchor: 'a' }],
  ])('counts the texts beside %s in a value or an unknown keyword', (_name, data) => {
    const values = { example: data, examples: [data], default: data, 'x-ui': data };
    const schema = { ...values, properties: { mail: { pattern: SLOW, ...values }, kind: { const: data } } };

    for (const reader of ['ajv', 'cfworker', 'zod', undefined] as const) {
      expect(matchLimitCheck(schema, reader)?.({ mail: 'a@' })).toBeUndefined();
      expect(matchLimitCheck(schema, reader)?.({ mail: long })?.path).toEqual(['mail']);
      expect(uncountedKeywordIn(schema, reader)).toBeUndefined();
    }
  });

  it('reads what a reference leads to as a schema, whatever its name is', () => {
    const schemas = { default: { properties: { a: { pattern: SLOW } } } };

    expect(
      firstUnmatched({ $ref: '#/components/schemas/default', components: { schemas } }, { a: long })?.path,
    ).toEqual(['a']);
  });

  it('reads the names of dependencies as names', () => {
    const dependencies = { default: { properties: { a: { $id: 'a', pattern: SLOW } } }, enum: ['a'] };

    expect(firstUnmatched({ dependencies }, { default: 1, a: long })?.path).toEqual(['a']);
  });
});

describe('schemaWithoutPatterns', () => {
  const limited = { type: 'string', pattern: SLOW };
  const without = { type: 'string' };
  const other = { type: 'string', pattern: '^a' };
  const values = { const: { pattern: SLOW }, enum: [null, { not: { pattern: SLOW } }], default: { pattern: SLOW } };
  const nullable = { oneOf: [{ $ref: '#/$defs/a' }, { type: 'null' }] };

  it.each<[string, Json, Json]>([
    ['beside other keywords', { ...limited, maxLength: 3 }, { ...without, maxLength: 3 }],
    ['beside a pattern without a limit', { items: limited, contains: other }, { items: without, contains: other }],
    ['in a definition', { $defs: { a: limited }, $ref: '#/$defs/a' }, { $defs: { a: without }, $ref: '#/$defs/a' }],
    [
      'beside a oneOf that refers to a definition without one',
      { $defs: { a: other }, properties: { a: nullable, b: limited } },
      { $defs: { a: other }, properties: { a: nullable, b: without } },
    ],
    [
      'beside a oneOf that refers to a definition of itself',
      { $defs: { a: { items: nullable } }, properties: { a: nullable, b: limited } },
      { $defs: { a: { items: nullable } }, properties: { a: nullable, b: without } },
    ],
    [
      'beside names without one',
      { patternProperties: { '^a': limited }, unevaluatedProperties: false },
      { patternProperties: { '^a': without }, unevaluatedProperties: false },
    ],
    ['in dependentSchemas', { dependentSchemas: { a: limited } }, { dependentSchemas: { a: without } }],
    [
      'in properties with the names of keywords',
      { properties: { not: limited, const: limited, pattern: limited }, required: ['pattern'] },
      { properties: { not: without, const: without, pattern: without }, required: ['pattern'] },
    ],
    ['but not in a value', { ...values, items: limited }, { ...values, items: without }],
  ])('leaves out a pattern with a limit %s', (_place, schema, rest) => {
    expect(schemaWithoutPatterns(schema, 'ajv')).toEqual(rest);
  });

  it.each<Json>([
    { oneOf: [limited, {}] },
    { items: { not: { properties: { a: limited } } } },
    { contains: limited },
    { if: limited, then: false },
    { $defs: { a: limited }, ...nullable },
    { $defs: { a: { items: { $ref: '#/$defs/b' } }, b: limited }, ...nullable },
    { $defs: { a: { $dynamicRef: '#a' } }, ...nullable, items: limited },
    { oneOf: [{ $ref: 'http://a.test/b' }], items: limited },
    { patternProperties: { [SLOW]: false } },
    { default: limited, items: { $ref: '#/default' } },
    { default: limited, items: { $recursiveRef: '#' } },
  ])('has none for %j, where a pattern can decide more than its text or stay', (schema) => {
    expect(schemaWithoutPatterns(schema, 'ajv')).toBeUndefined();
  });
});
