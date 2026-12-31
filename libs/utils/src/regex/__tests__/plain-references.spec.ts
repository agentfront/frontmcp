import { readReferences, type SchemaReader } from '../plain-references';

type Json = Record<string, unknown>;

/** Where the `$ref` of a schema with the title `from` leads, as the title there; or the keyword that is not followed. */
function read(root: Json, reader: SchemaReader | undefined = 'ajv'): unknown {
  const references = readReferences(root, reader);
  if ('unread' in references) return references.unread;
  if (references.dynamic) return references.dynamic;
  return Object.fromEntries([...references.targets].map(([schema, to]) => [schema['title'], titleOf(to)]));
}
const titleOf = (schema: unknown) => (typeof schema === 'object' ? (schema as Json)['title'] : schema);

const from = (reference: unknown, beside: Json = {}) => ({ title: 'from', $ref: reference, ...beside });
const to = { title: 'to' };

describe('readReferences', () => {
  it.each<[string, Json, unknown]>([
    ['the root', { title: 'root', items: from('#') }, 'root'],
    ['a definition', { $defs: { a: to }, items: from('#/$defs/a') }, 'to'],
    ['a part of the schema', { properties: { a: { items: to }, b: from('#/properties/a/items') } }, 'to'],
    ['one of a list', { anyOf: [from('#/anyOf/1'), to] }, 'to'],
    ['a boolean schema', { $defs: { any: true }, items: from('#/$defs/any') }, true],
    ['an escaped name', { $defs: { 'a/b~c': to }, items: from('#/$defs/a~1b~0c') }, 'to'],
    [
      'a schema of an OpenAPI document',
      { components: { schemas: { A: to } }, not: from('#/components/schemas/A') },
      'to',
    ],
    ['the names of definitions', { $defs: { a: {}, title: 'names' }, items: from('#/$defs') }, 'names'],
    [
      'a definition below a root with an $id',
      { $id: 'https://a.com/b', $defs: { a: to }, not: from('#/$defs/a') },
      'to',
    ],
    ['an $id that is a name', { $defs: { a: { ...to, $id: 'T0' } }, items: from('T0') }, 'to'],
    ['the $id it stands in', { title: 'root', $id: 'T0', items: from('T0') }, 'root'],
    ['the whole schema beside an $id', { title: 'root', items: from('#'), not: { $id: 'T0' } }, 'root'],
    [
      'the whole schema beside an address',
      { title: 'root', items: from('#'), not: { $id: 'https://a.com/#' } },
      'root',
    ],
    ['an $id beside another one', { $defs: { T0: { ...to, $id: 'T0' } }, items: { $id: 'T1', not: from('T0') } }, 'to'],
  ])('follows a $ref to %s', (_name, schema, target) => {
    expect(read(schema)).toEqual({ from: target });
  });

  it.each<[string, Json, string, string?]>([
    ['a $ref to nothing', { items: from('#/$defs/a') }, '$ref'],
    ['a $ref to a list', { allOf: [], items: from('#/allOf') }, '$ref'],
    ['a $ref to another document', { items: from('https://a.com/b') }, '$ref'],
    ['a $ref to an anchor', { $defs: { a: { $anchor: 'a' } }, items: from('#a') }, '$ref'],
    ['a $ref that is no text', { items: from(5) }, '$ref'],
    ['a pointer with a space at its end', { $defs: { a: to, 'a ': to }, items: from('#/$defs/a ') }, '$ref'],
    ['a pointer with a line break', { $defs: { a: to, 'a\n': to }, items: from('#/$defs/a\n') }, '$ref'],
    [
      'a pointer below an $id',
      { items: { $id: 'T0', $defs: { a: to }, not: from('#/$defs/a') }, $defs: { a: to } },
      '$ref',
      '/items/not',
    ],
    ['# below an $id', { items: { $id: 'https://a.com/b', not: from('#') } }, '$ref', '/items/not'],
    ['a name that two schemas have', { $defs: { a: { $id: 'T0' }, b: { $id: 'T0' } }, items: from('T0') }, '$ref'],
    ['a pointer that an $id has', { $defs: { a: to, b: { $id: '#/$defs/a' } }, items: from('#/$defs/a') }, '$ref'],
    [
      'a pointer that an $anchor has',
      { $defs: { a: to, b: { $anchor: '/$defs/a' } }, items: from('#/$defs/a') },
      '$ref',
    ],
    [
      'a pointer that an $id in an example has',
      { $defs: { a: to }, example: { $id: 'b#/$defs/a' }, items: from('#/$defs/a') },
      '$ref',
    ],
    [
      'a name that an example has',
      { $defs: { a: { $id: 'T0' } }, examples: [{ $id: 'T0' }], items: from('T0') },
      '$ref',
    ],
    [
      'a pointer below an $id in an example',
      { items: from('#/example/a'), example: { $id: 'b', a: from('#/a'), $defs: {} }, a: to },
      '$ref',
      '/example/a',
    ],
    ['a pointer with an escaped #', { $defs: { 'a#b': to }, items: from('#/$defs/a%23b') }, '$ref'],
    ['a pointer with an escaped %', { $defs: { '100%': to }, items: from('#/$defs/100%25') }, '$ref'],
    ['a pointer with an escaped /', { $defs: { a: { b: to } }, items: from('#/$defs/a%2Fb') }, '$ref'],
    ['a pointer with an escaped ~', { $defs: { 'a/b': to }, items: from('#/$defs/a%7e1b') }, '$ref'],
    ['a pointer with a tab', { $defs: { ab: to, 'a\tb': to }, items: from('#/$defs/a\tb') }, '$ref'],
    ['a pointer with an escaped tab', { $defs: { 'a\tb': to }, items: from('#/$defs/a%09b') }, '$ref'],
    ['a pointer with a space at its end', { $defs: { 'a ': to }, items: from('#/$defs/a ') }, '$ref'],
    ['a pointer with a line separator', { $defs: { a: to, 'a\u2028b': to }, items: from('#/$defs/a\u2028b') }, '$ref'],
    [
      'a pointer with an escaped line separator',
      { $defs: { 'a\u2028b': to }, items: from('#/$defs/a%E2%80%A8b') },
      '$ref',
    ],
    [
      'a pointer with an escaped paragraph separator',
      { $defs: { 'a\u2029b': to }, items: from('#/$defs/a%e2%80%a9b') },
      '$ref',
    ],
    ['a pointer with an escape that is none', { $defs: { 'a%zz': to }, items: from('#/$defs/a%zz') }, '$ref'],
    [
      'a pointer with bytes that are no character',
      { $defs: { 'a%E2%28': to }, items: from('#/$defs/a%E2%28') },
      '$ref',
    ],
    ['a name with a dot', { $defs: { a: { $id: 'a.json' } }, items: from('a.json') }, '$ref'],
    ['a name of no schema', { $defs: { a: to }, items: from('T0') }, '$ref'],
    [
      'a name beside a root address',
      { $id: 'https://a.com/b', $defs: { a: { $id: 'T0' } }, items: from('T0') },
      '$ref',
    ],
    [
      'a name beside an address',
      { $defs: { a: { $id: 'T0' } }, items: from('T0'), not: { $id: 'https://a.com/b' } },
      '$ref',
    ],
    [
      'a name beside a pointer as $id',
      { $defs: { a: { $id: 'T0' } }, items: from('T0'), not: { $id: '#/not' } },
      '$ref',
    ],
    [
      'a pointer below an $id in what holds it',
      { items: { dependencies: { $id: 'a/', b: from('#/$defs/a') } }, $defs: { a: to } },
      '$ref',
      '/items/dependencies/b',
    ],
    [
      'a pointer in the schema of a name',
      { items: from('T0'), $defs: { a: { $id: 'T0', items: from('#/$defs/b') }, b: to } },
      '$ref',
      '/$defs/a/items',
    ],
    ['a $dynamicRef', { items: { $dynamicRef: '#a' } }, '$dynamicRef'],
    ['a $recursiveRef', { items: { $recursiveRef: '#' } }, '$recursiveRef'],
    [
      'the address of a reference',
      { $defs: { a: to }, items: from('#/$defs/a', { __absolute_ref__: '#' }) },
      '__absolute_ref__',
    ],
    ['a list as pattern', { items: { pattern: ['a'] } }, 'pattern'],
    ['prefixItems that is no list', { items: { prefixItems: { length: 1, 0: to } } }, 'prefixItems'],
    ['a list as properties', { items: { properties: [to] } }, 'properties'],
    ['a list as patternProperties', { items: { patternProperties: [to] } }, 'patternProperties'],
    [
      'what a $ref leads to',
      { items: from('#/$defs/a'), $defs: { a: { $dynamicRef: '#a' } } },
      '$dynamicRef',
      '/$defs/a',
    ],
  ])('names the keyword and its place for %s', (_name, schema, keyword, path = '/items') => {
    expect(read(schema)).toEqual({ keyword, path });
  });

  it.each([
    ['a space', 'My Address', ['My Address', 'My%20Address']],
    ['< and >', 'Page<User>', ['Page<User>', 'Page%3CUser%3E', 'Page%3cUser%3e']],
    ['a +', 'Shop+Item', ['Shop+Item', 'Shop%2BItem', 'Shop%2bItem']],
    ['a scope', '@shop/item', ['@shop~1item', '%40shop~1item']],
    ['another script', '住所', ['住所', '%E4%BD%8F%E6%89%80', '%e4%bd%8f所']],
    ['an accent', 'é', ['é', '%C3%A9']],
    ['a letter that is escaped', 'ab', ['a%62', '%61%62']],
  ])('follows a pointer to a name with %s', (_name, key, spellings) => {
    for (const spelling of spellings) {
      const schema = { $defs: { [key]: { properties: { a: to } } }, items: from(`#/$defs/${spelling}/properties/a`) };

      expect(read(schema)).toEqual({ from: 'to' });
      expect(read({ $id: 'https://a.com/b', ...schema })).toEqual({ from: 'to' });
    }
  });

  it.each([
    ['one is the other with an escape', 'a<b', 'a%3Cb', 'a<b'],
    ['one is the other with an escape, named so', 'a<b', 'a%3Cb', 'a%3Cb'],
    ['one has half of a surrogate pair', 'a \ufffd', 'a \ud800', 'a \ufffd'],
  ])('does not follow a pointer to one of two keys where %s', (_name, one, two, spelling) => {
    const $defs = { a: { properties: { [one]: to, [two]: {} } } };

    expect(read({ $defs, items: from(`#/$defs/a/properties/${spelling}`) })).toEqual({
      keyword: '$ref',
      path: '/items',
    });
  });

  it('follows a pointer to one of two keys that no escape makes the same', () => {
    const $defs = { 'e\u0301': {}, é: to, 'a<b': {}, 'c%zz': {} };

    expect(read({ $defs, items: from('#/$defs/é') })).toEqual({ from: 'to' });
  });

  it('follows a pointer to a key of letters beside one that is the same with an escape', () => {
    const properties = { name: to, 'n%61me': {} };

    expect(read({ $defs: { 'a b': { properties } }, items: from('#/$defs/a b/properties/name') })).toEqual({
      from: 'to',
    });
  });

  it.each(['#/$defs/a+b', '#/$defs/a%2Bb', '#/$defs/@ab', '#/$defs/abé', 'https://a.com/b#/$defs/ab%C3%A9'])(
    'follows a pointer beside the address of another part with one more character: %s',
    ($id) => {
      expect(read({ $defs: { ab: to, other: { $id } }, items: from('#/$defs/ab') })).toEqual({ from: 'to' });
    },
  );

  it.each([
    ['with escapes', '#/$defs/%E4%BD%8F%E6%89%80'],
    ['with escapes again', '#/$defs/%25E4%25BD%258F%25E6%2589%2580'],
    ['as it is', 'https://a.com/b#/$defs/住所'],
    ['with white space', '#/$defs/住 所\n'],
  ])('does not follow a pointer to a name that another part has as its address, %s', (_name, $id) => {
    const schema = { $defs: { 住所: to }, items: from('#/$defs/住所') };

    expect(read({ ...schema, examples: [{ $id: 'https://a.com/#/orders/5' }] })).toEqual({ from: 'to' });
    expect(read({ ...schema, 'x-other': { $id } })).toEqual({ keyword: '$ref', path: '/items' });
  });

  it('does not follow a pointer with a space that another part has as its address, with an escape', () => {
    const schema = { $defs: { 'a b': to }, items: from('#/$defs/a b') };

    expect(read(schema)).toEqual({ from: 'to' });
    expect(read({ ...schema, 'x-other': { $id: '#/$defs/a%20b' } })).toEqual({ keyword: '$ref', path: '/items' });
  });

  it.each<[string, string | undefined, Json]>([
    ['alone', undefined, { $id: '#/$defs/a' }],
    ['behind an address', 'https://a.com/b', { $id: 'https://a.com/b#/$defs/a' }],
    ['behind one with an escaped #', 'a%23b', { $id: 'a%23b#/$defs/a' }],
    ['behind another path', 'https://a.com/b', { $id: 'c%23d/../b#/$defs/a' }],
    ['behind a % that is no escape', 'https://a.com/%zz', { $id: 'https://a.com/%zz#/$defs/a' }],
    ['with escapes', 'https://a.com/b', { $id: 'https://a.com/b#/%24defs/%61' }],
    ['with white space', undefined, { $id: ' #/$d\tefs/a\n ' }],
    ['with white space in an escape', undefined, { $id: '#/$defs/%6\t1' }],
    ['with an escaped escape', undefined, { $id: '#/$defs/%252561' }],
    ['beside an escape that is none', undefined, { $id: '%zz#/$defs/%61' }],
    ['before a line separator', undefined, { $id: '#/$defs/a\u2028b' }],
    ['with a # at its end', 'https://a.com/b', { $id: '#/$defs/a#' }],
    ['as an anchor', undefined, { $anchor: '/$defs/a' }],
    ['in a list', undefined, { $anchor: ['/$defs/a'] }],
  ])('does not follow a pointer that another part has as its address, %s', (_name, $id, other) => {
    const schema = { ...($id === undefined ? {} : { $id }), $defs: { a: to }, items: from('#/$defs/a') };
    const any = (root: Json) => read(root, 'cfworker');

    expect(any(schema)).toEqual({ from: 'to' });
    expect(any({ ...schema, 'x-other': other })).toEqual({ keyword: '$ref', path: '/items' });
    expect(any({ ...schema, examples: [{ b: other }] })).toEqual({ keyword: '$ref', path: '/items' });
    expect(any({ ...schema, 'x-other': [other, { ...other }] })).toEqual({ keyword: '$ref', path: '/items' });
  });

  it.each<[string, unknown]>([
    ['the same name', 'T0'],
    ['a path', './T0'],
    ['a protocol', 'https:T0'],
    ['a # at its end', 'https://a.com/T0#'],
    ['an escape', 'T%30'],
    ['a line break', 'T\n0/'],
    ['an escape beside one that is none', '%zz/T%30'],
    ['a list', ['T0']],
  ])('does not follow a name that a value can have as its address, with %s', (_name, id) => {
    const schema = { $defs: { a: { ...to, $id: 'T0' } }, items: from('T0') };

    expect(
      read({ ...schema, examples: [{ id: 'way/1' }, { id: 7 }, { id: 'https://a.com/#/b' }] }, 'cfworker'),
    ).toEqual({
      from: 'to',
    });
    expect(read({ ...schema, examples: [{ id }] }, 'cfworker')).toEqual({ keyword: '$ref', path: '/items' });
    expect(read({ ...schema, examples: [{ id }] })).toEqual({ from: 'to' });
  });

  it.each([
    ['with an escape', 'a%2Bb'],
    ['with a %', '100%'],
    ['with a #', 'a#b'],
    ['with a /', 'a/b'],
    ['with a ~', 'a~1b'],
    ['with a line separator', 'a\u2028b'],
    ['with half of a surrogate pair', 'a\ud800'],
    ['with a space at its end', 'a '],
    ['without a character', ''],
  ])('does not follow a name below a key %s', (_name, key) => {
    const schemaOf = (at: string) => ({ dependentSchemas: { [at]: { not: { ...to, $id: 'T0' } } }, items: from('T0') });

    for (const plain of ['a', '住所', '^(.*)$', 'My tree', '@a+b'])
      expect(read(schemaOf(plain))).toEqual({ from: 'to' });
    expect(read(schemaOf(key))).toEqual({ keyword: '$ref', path: '/items' });
  });

  it.each<[string, Json]>([
    ['a GeoJSON feature', { type: 'Feature', geometry: null, properties: { id: 'way/1', name: 'a' } }],
    ['a list of properties', { properties: ['a', 'b'], definitions: [{ id: 1 }], pattern: ['*.ts'] }],
    ['a reference to elsewhere', { $ref: './user.json#/User', id: 'https://a.com/#/orders/5' }],
    ['a reference that is no text', { $ref: { a: 1 }, $id: 5, $anchor: {} }],
    [
      'a JSON Schema',
      { $id: 'https://a.com/b', $anchor: 'a', items: { $ref: '#a' }, $defs: { a: { $dynamicRef: '#a' } } },
    ],
    ['links', { _links: { self: { $ref: 'https://a.com/b?c=1#/items' } }, id: 'order#1/2' }],
  ])('reads nothing in a value or an unknown keyword, such as %s', (_name, value) => {
    const values = { example: value, examples: [value], default: value, 'x-ui': value };
    const items = { ...from('T0', values), allOf: [{ const: value }, { enum: [value] }], not: from('#/$defs/a') };
    const $defs = { a: { ...to, $id: 'T0', ...values }, unused: { $dynamicRef: '#a' } };

    expect(read({ title: 'root', items, $defs, ...values })).toEqual({ from: 'to' });
    expect(read({ properties: { a: values }, ...values })).toEqual({});
  });

  it('reads what a $ref leads to in a value', () => {
    expect(read({ items: from('#/default/a'), default: { a: to } })).toEqual({ from: 'to' });
    expect(read({ items: { $ref: '#/default/a' }, default: { a: { $dynamicRef: '#' } } })).toEqual({
      keyword: '$dynamicRef',
      path: '/default/a',
    });
  });

  it('takes anchors and pointers as an $id where no $ref needs them', () => {
    const a = { ...to, $id: '#/properties/a', $anchor: 'a', $dynamicAnchor: 'b' };

    expect(read({ $id: 'https://a.com/b.json', properties: { a, b: from('#/properties/a') } })).toEqual({ from: 'to' });
  });

  it.each<[string, Json]>([
    ['a longer pointer', { $defs: { a: { items: to } }, items: from('#/$defs/a/items') }],
    ['a pointer to another part', { properties: { a: to }, items: from('#/properties/a') }],
  ])('takes no more than #/$defs/name for Zod and for any reader: %s', (_name, schema) => {
    expect(read(schema)).toEqual({ from: 'to' });
    expect(read(schema, 'zod')).toEqual({ keyword: '$ref', path: '/items' });
    expect(readReferences(schema)).toEqual({ unread: { keyword: '$ref', path: '/items' } });
  });

  it('follows a pointer beside a property with the name of a keyword', () => {
    const properties = {
      id: { type: 'string' },
      $id: { type: 'string' },
      $anchor: { type: 'string' },
      a: from('#/$defs/a'),
    };

    for (const reader of ['ajv', 'cfworker'] as const) {
      expect(read({ $defs: { a: to }, properties }, reader)).toEqual({ from: 'to' });
    }
  });

  it('does not follow a pointer that its own part and another one have as their address', () => {
    const $defs = { a: { ...to, $id: '#/$defs/a' } };

    expect(read({ $defs, items: from('#/$defs/a') })).toEqual({ from: 'to' });
    expect(read({ 'x-other': { $id: '#/$defs/a' }, $defs, items: from('#/$defs/a') })).toEqual({
      keyword: '$ref',
      path: '/items',
    });
  });

  it('reads a schema again that also stands below an $id', () => {
    const shared = from('#/$defs/a');
    const schema = { $defs: { a: to }, properties: { one: shared, two: { $id: 'T0', not: shared } } };

    expect(read(schema)).toEqual({ keyword: '$ref', path: '/properties/two/not' });
  });

  it.each<[string, string, Json]>([
    ['with spaces', '#/$defs/List of A', { 'List of A': to }],
    ['with an escape of a URL, which is none for Zod', '#/$defs/a%20b', { 'a%20b': to, 'a b': {} }],
    ['with a percent sign alone', '#/$defs/100%', { '100%': to }],
    ['with a slash and a tilde', '#/$defs/a~1b~01', { 'a/b~1': to }],
  ])('takes the name of a definition as Zod does: %s', (_name, $ref, $defs) => {
    expect(read({ $defs, items: from($ref) }, 'zod')).toEqual({ from: 'to' });
  });

  it('does not follow a name for Zod that no definition has', () => {
    const unread = { keyword: '$ref', path: '/items' };

    expect(read({ $defs: { 'a b': to }, items: from('#/$defs/a%20b') }, 'zod')).toEqual(unread);
    expect(read({ $defs: {}, items: from('#/$defs/constructor') }, 'zod')).toEqual(unread);
    expect(read({ items: from('#/$defs/a') }, 'zod')).toEqual(unread);
  });

  it('looks for a definition where Zod does, whichever keyword the $ref has', () => {
    expect(read({ $defs: { a: to }, definitions: { a: {} }, items: from('#/definitions/a') }, 'zod')).toEqual({
      from: 'to',
    });
    expect(read({ definitions: { a: to }, items: from('#/definitions/a') }, 'zod')).toEqual({ from: 'to' });
  });

  it('takes no pointer to `definitions` where the schema has `$defs` too, if any reader can come after it', () => {
    const schema = { $defs: { a: {} }, definitions: { a: to }, items: from('#/definitions/a') };

    expect(readReferences(schema)).toEqual({ unread: { keyword: '$ref', path: '/items' } });
    for (const reader of ['ajv', 'cfworker'] as const) expect(read(schema, reader)).toEqual({ from: 'to' });
    expect(readReferences({ ...schema, $defs: undefined })).toHaveProperty('targets');
  });

  it('takes no $id for Zod, which reads none', () => {
    const $defs = { a: { ...to, $id: 'T0' }, b: { $id: '#/$defs/a' } };

    expect(read({ $defs, items: from('#/$defs/a') }, 'zod')).toEqual({ from: 'to' });
    expect(read({ $defs, items: from('T0') }, 'zod')).toEqual({ keyword: '$ref', path: '/items' });
    expect(read({ $defs: { a: to }, items: { ...from('#/$defs/a'), $dynamicRef: '#a' } }, 'zod')).toEqual({
      from: 'to',
    });
  });

  it('takes a property for a property, whatever its name is', () => {
    const names = ['$id', 'id', '$ref', '$anchor', '$dynamicRef', '$recursiveRef', 'pattern', '$defs', 'constructor'];
    const properties = Object.fromEntries(names.map((name) => [name, { type: 'string' }]));

    expect(read({ $defs: { a: to }, properties: { ...properties, a: from('#/$defs/a') } })).toEqual({ from: 'to' });
  });

  it('follows the references beside an example with an id', () => {
    const example = { id: 'order#1', items: [{ id: 5 }, { id: 'T0' }, { id: 'T0' }] };

    expect(read({ $defs: { a: to }, items: from('#/$defs/a'), example, examples: [example] })).toEqual({ from: 'to' });
  });

  it('reads a schema that holds itself as an object', () => {
    const schema: Json = { title: 'root', items: from('#') };
    schema['not'] = schema;

    expect(read(schema)).toEqual({ from: 'root' });
  });
});
