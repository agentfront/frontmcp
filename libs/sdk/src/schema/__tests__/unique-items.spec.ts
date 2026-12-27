import { AjvJsonSchemaValidator } from '@frontmcp/protocol';

import type { JsonSchemaObject } from '../entry-schema.types';
import { compileJsonSchemaCheck, URL_PATTERN } from '../json-schema-check';

const equal = (j: number, i: number) => `must NOT have duplicate items (items ## ${j} and ${i} are identical)`;

describe('a list with uniqueItems', () => {
  const check = compileJsonSchemaCheck({ type: 'object', properties: { list: { type: 'array', uniqueItems: true } } });

  it.each([
    ['numbers and texts', [1, '1', 0, '0', 1.5, true, 'true', null, 'null', '']],
    ['lists', [[], [[]], [1, 2], [2, 1], ['1,2'], ['1', '2'], '[1,2]', [1, [2]]]],
    ['objects', [{}, { a: 1 }, { b: 1 }, { a: '1' }, { a: 1, b: 2 }, { a: { b: 2 } }, { a: [1] }, '{"a":1}']],
    ['values that JSON has not', [new Date(1), new Date(2), 1n, 2n, { at: new Date(1) }, { at: new Date(2) }]],
  ])('takes unequal %s', (_name, list) => {
    expect(check({ list })).toBeUndefined();
  });

  it.each([
    ['numbers', [0, 1, -0], [0, 2]],
    ['lists', [[1, [2]], [2], [1, [2]]], [0, 2]],
    [
      'objects with their names in another order',
      [
        { a: 1, b: { c: 2, d: [3] } },
        { b: { d: [3], c: 2 }, a: 1 },
      ],
      [0, 1],
    ],
    ['dates', ['a', new Date(1), new Date(1)], [1, 2]],
    ['items, the last pair of them', [{ a: 1 }, 'b', { a: 1 }, 'b', { a: 1 }, 'c'], [2, 4]],
  ])('names equal %s', (_name, list, [j, i]) => {
    expect(check({ list })).toEqual([{ path: ['list'], message: equal(j, i) }]);
  });

  it('is checked with the items, also where a $ref stands for them', () => {
    const tag = { type: 'object', properties: { name: { type: 'string' } } };
    const withTags = (list: object): JsonSchemaObject => ({ type: 'array', ...list, $defs: { tag } });
    const tags = [{ name: 'a' }, { name: 5 }, { name: 'a' }];
    const wrongName = { path: [1, 'name'], message: 'must be string' };

    const checkTags = compileJsonSchemaCheck(withTags({ uniqueItems: true, items: { $ref: '#/$defs/tag' } }));
    expect(checkTags(tags)).toEqual([wrongName, { path: [], message: equal(0, 2) }]);
    expect(checkTags([{ name: 'a' }, { name: 'b' }])).toBeUndefined();
    const checkAny = compileJsonSchemaCheck(withTags({ uniqueItems: false, items: { $ref: '#/$defs/tag' } }));
    expect(checkAny(tags)).toEqual([wrongName]);
    expect(compileJsonSchemaCheck({ type: 'array', uniqueItems: true, items: { type: 'string' } })(['a', 'a'])).toEqual(
      [{ path: [], message: equal(1, 0) }],
    );
  });
});

describe('a text with the format url', () => {
  const check = compileJsonSchemaCheck({ type: 'string', format: 'url' });

  it.each(['http://example.com', 'https://user:p:w@example.com:8080/a?b=c#d', 'ftp://user@8.8.8.8/@'])(
    'can be %s',
    (url) => {
      expect(check(url)).toBeUndefined();
    },
  );

  it.each([
    'example.com',
    'http://localhost',
    'http://user:pw@',
    'http://user:p w@example.com',
    'http://example.com ',
    'http://my\u3000example.com',
  ])('is not %s', (text) => {
    expect(check(text)).toEqual([{ path: [], message: 'must match format "url"' }]);
  });

  it('can have any length', () => {
    const path = 'a'.repeat(200_000);

    expect(check(`https://example.com/${path}`)).toBeUndefined();
    expect(check(`https://example.com:${path}`)).toEqual([{ path: [], message: 'must match format "url"' }]);
  });

  it('is what Ajv takes for one, with one way to read a user and a password', () => {
    const { ajv } = new AjvJsonSchemaValidator() as unknown as { ajv: { formats: { url: RegExp } } };
    const { source, flags } = ajv.formats.url;

    expect(source).toContain('(?:\\S+(?::\\S*)?@)?');
    expect(URL_PATTERN.source).toBe(source.replace('\\S+(?::\\S*)?@', '\\S+@'));
    expect(URL_PATTERN.flags).toBe(flags);
  });
});
