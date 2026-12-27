import { matchLimitCheck, MAX_MATCH_STEPS, slowPatternsIn, type UnmatchedText } from '../match-limit';

type Json = Record<string, unknown>;

const SLOW = '[a-z]+@';
const long = 'a'.repeat(20_000);

const firstUnmatched = (schema: unknown, value: unknown): UnmatchedText | undefined => {
  const check = matchLimitCheck(schema);
  if (!check) throw new Error('The schema has no limit');
  return check(value);
};

describe('matchLimitCheck', () => {
  it.each<[string, unknown]>([
    ['no pattern', { type: 'object', properties: { a: { type: 'string' } } }],
    ['only patterns with a time in proportion to the text', { patternProperties: { '^x-': { pattern: '^[a-z]*$' } } }],
    ['a pattern that is not one', { pattern: '(' }],
    ['no schema', true],
    ['nothing', undefined],
  ])('has nothing to check for a schema with %s', (_name, schema) => {
    expect(matchLimitCheck(schema)).toBeUndefined();
  });

  it('says what is too long, how long it is and what the limit is', () => {
    const schema = { properties: { to: { items: { pattern: SLOW } } } };

    expect(MAX_MATCH_STEPS).toBe(200_000_000);
    expect(firstUnmatched(schema, { to: ['a@', long] })).toEqual({
      path: ['to', 1],
      message:
        'a text of 20000 characters is not matched with the pattern [a-z]+@: ' +
        'that can take more steps than the 200000000 that all texts of one call can take',
      pattern: { pattern: SLOW, path: '/properties/to/items' },
    });
    expect(firstUnmatched({ patternProperties: { [SLOW]: {} } }, { [long]: 1 })).toEqual({
      path: [],
      pattern: { pattern: SLOW, path: '' },
      message: expect.stringMatching(
        /^a property name of 20000 characters is not matched with the pattern \[a-z\]\+@: /,
      ),
    });
  });

  it('says so where the maxLength beside the pattern is shorter', () => {
    expect(firstUnmatched({ pattern: SLOW, maxLength: 50 }, long)).toMatchObject({
      path: [],
      message: 'a text of 20000 characters is longer than its maxLength of 50',
    });
    // Another branch can take it, so what is not too long to be matched is left to the validator
    expect(firstUnmatched({ anyOf: [{ pattern: SLOW, maxLength: 5 }, {}] }, 'a'.repeat(6))).toBeUndefined();
  });

  it('says where the pattern is of two that are alike, and the first place where that is not known', () => {
    const schema = { properties: { a: { pattern: SLOW }, 'b/c': { items: { pattern: SLOW } } } };

    expect(firstUnmatched(schema, { 'b/c': [long] })?.pattern?.path).toBe('/properties/b~1c/items');
    expect(firstUnmatched({ ...schema, $ref: 'https://example.com/other' }, long)?.pattern?.path).toBe('/properties/a');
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
      ['20,000 characters that are searched for nothing', SLOW, long],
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

    it('is one for all patterns and places, and starts again with each value', () => {
      const check = matchLimitCheck(list);
      const half = { to: texts(1, 7_000), cc: texts(1, 7_000, 'x') };

      expect(check?.(half)).toBeUndefined();
      expect(check?.(half)).toBeUndefined();
      expect(check?.({ to: texts(1, 9_000), cc: texts(1, 9_000, 'x') })?.path).toEqual([expect.any(String), 0]);
    });

    it('does not count what a pattern with a time in proportion to the text takes', () => {
      const schema = { properties: { ...list.properties, body: { pattern: '^[a-z]*$' }, note: { type: 'string' } } };

      expect(
        firstUnmatched(schema, { body: 'a'.repeat(1_000_000), note: 'a'.repeat(1_000_000), to: ['a@'] }),
      ).toBeUndefined();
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
      expect(matchLimitCheck(tuple, { rereadsItems: true })?.([long, 1])?.path).toEqual([0]);
      expect(
        matchLimitCheck({ ...tuple, items: {}, contains: text }, { rereadsItems: true })?.(['a', 1]),
      ).toBeUndefined();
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
      ['an escaped $ref', { $defs: { 'a/b c~': text }, $ref: '#/$defs/a~1b%20c~0' }, long, []],
      ['an anchor', { $defs: { text: { ...text, $anchor: 'text' } }, $ref: '#text' }, long, []],
      ['$dynamicRef', { $defs: { text: { ...text, $dynamicAnchor: 'text' } }, $dynamicRef: '#text' }, long, []],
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

    it.each<[string, Json]>([
      ['that is not resolved', { $ref: 'https://example.com/other', $defs }],
      ['to nothing', { $ref: '#/$defs/other', $defs }],
      ['beside an $id inside', { $ref: '#/$defs/plain', $defs: { ...$defs, plain: { $id: 'plain' } } }],
    ])('anywhere below a reference %s', (_name, schema) => {
      expect(firstUnmatched(schema, [{ a: long }])?.path).toEqual([0, 'a']);
      expect(firstUnmatched(schema, { [long]: 1 })?.path).toEqual([]);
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
      const depth = 400_000;
      const value = JSON.parse(`${'['.repeat(depth)}"${long}"${']'.repeat(depth)}`);
      const time = started();

      expect(firstUnmatched({ anyOf: [{ items: { $ref: '#' } }, { pattern: SLOW }] }, value)?.path).toHaveLength(depth);
      expect(time()).toBeLessThan(5_000);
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

    it('until that takes as long as the texts can', () => {
      let value: Json = { a: 'a@' };
      for (let depth = 0; depth < 40; depth++) value = { left: value, right: value };
      const time = started();

      expect(firstUnmatched({ additionalProperties: { $ref: '#' }, pattern: SLOW }, value)).toEqual({
        path: expect.any(Array),
        message:
          'the texts from here on are not matched with their patterns: ' +
          'to find them can take more steps than the 200000000 that all texts of one call can take',
      });
      expect(time()).toBeLessThan(10_000);
    });
  });
});

describe('slowPatternsIn', () => {
  it('names the patterns that can take too long for a text of 1,000 characters, and where they are', () => {
    const schema = {
      properties: {
        tags: { items: { pattern: '^([^,]+,?)+$' } },
        // Slow for a text of two characters in turns, and for none of one
        pairs: { pattern: '^(?:ab|a|b)*$' },
        mail: { pattern: SLOW },
        pattern: { const: { pattern: '^(a|a)*$' } },
      },
      patternProperties: { '^(x|x)*$': {}, '^y': { anyOf: [{ pattern: '^(a?){30}$' }] } },
    };

    expect(slowPatternsIn(schema)).toEqual([
      { pattern: '^(x|x)*$', path: '' },
      { pattern: '^(?:ab|a|b)*$', path: '/properties/pairs' },
      { pattern: '^([^,]+,?)+$', path: '/properties/tags/items' },
      { pattern: '^(a?){30}$', path: '/patternProperties/^y/anyOf/0' },
    ]);
  });

  it.each([undefined, true, {}, { pattern: '(' }, { pattern: 1 }, { patternProperties: { '^[a-z]+$': true } }])(
    'names none in %j',
    (schema) => {
      expect(slowPatternsIn(schema)).toEqual([]);
    },
  );

  it('reads a schema that refers to itself', () => {
    const node: Json = { pattern: '^(a|a)*$' };
    node['anyOf'] = [node];

    expect(slowPatternsIn(node)).toEqual([{ pattern: '^(a|a)*$', path: '' }]);
  });
});
