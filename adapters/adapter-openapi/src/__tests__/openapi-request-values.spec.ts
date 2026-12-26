/** The values `buildRequest` refuses: the ones an API would read as something else, or a request can't carry. */

import { InvalidInputError, PublicMcpError } from '@frontmcp/sdk';

import { buildRequest } from '../openapi.utils';
import { BASE_URL, NO_CREDENTIALS, requestOf, toolOf, type DocumentedOperation } from './operation.fixture';

async function refusalOf(operation: DocumentedOperation, input: Record<string, unknown>): Promise<Error> {
  return requestOf(operation, input).then(
    () => {
      throw new Error('expected a refusal');
    },
    (error: Error) => error,
  );
}

const SCHEMAS = { text: { type: 'string' }, any: {}, list: { type: 'array', items: {} } };

/** An operation with the parameter `value`. */
function withValue(parameter: Record<string, unknown>): DocumentedOperation {
  const path = parameter['in'] === 'path' ? '/items/{value}' : '/items';
  return { path, parameters: [{ name: 'value', required: true, schema: SCHEMAS.any, ...parameter }] };
}

describe('buildRequest values', () => {
  it.each<[string, Record<string, unknown>, unknown, string]>([
    ['a list in a path', { in: 'path' }, ['a,b', 'c'], ','],
    ['an exploded label', { in: 'path', style: 'label', explode: true }, ['a.b', 'c'], '.'],
    ['an exploded matrix parameter', { in: 'path', style: 'matrix', explode: true }, ['a;b', 'c'], ';'],
    ['a list in a header', { in: 'header' }, ['a,b', 'c'], ','],
    ['a list in a cookie', { in: 'cookie', explode: false }, ['a,b', 'c'], ','],
    ['an unexploded list in a query', { in: 'query', explode: false }, ['a,b'], ','],
    ['a list with spaces between its items', { in: 'query', style: 'spaceDelimited', explode: false }, ['a b'], ' '],
    ['a text of a header that takes a list', { in: 'header', schema: SCHEMAS.list }, 'a,b', ','],
    ['the values of an object', { in: 'header' }, { role: 'a,b' }, ','],
    ['the names of an object', { in: 'header' }, { 'a,b': 'role' }, ','],
    ['the names of an exploded object', { in: 'header', explode: true }, { 'a=b': 'role' }, '='],
  ])('refuses the separator of %s inside one of its values', async (_case, parameter, value, separator) => {
    const refusal = await refusalOf(withValue(parameter), { value });

    expect(refusal).toBeInstanceOf(InvalidInputError);
    expect(refusal.message).toBe(
      `${parameter['in']} parameter 'value' joins its values with '${separator}', so none of them can contain it (operation 'op')`,
    );
  });

  it.each<[string, Record<string, unknown>, unknown]>([
    ['a text', { schema: SCHEMAS.text }, 'a;b'],
    ['a text of an exploded parameter', { schema: SCHEMAS.text, explode: true }, 'a;b'],
    ['an item of a list', {}, ['a;b', 'c']],
    ['a value of an object', { explode: false }, { size: 'a;b' }],
    ['a name of an object', {}, { 'a;b': 1 }],
  ])("refuses a ';' in %s of a matrix parameter", async (_case, parameter, value) => {
    const refusal = await refusalOf(withValue({ in: 'path', style: 'matrix', ...parameter }), { value });

    expect(refusal).toBeInstanceOf(InvalidInputError);
    expect(refusal.message).toBe(
      "path parameter 'value' is a matrix parameter, which a ';' ends, so it cannot contain one (operation 'op')",
    );
  });

  it('sends the separator in the default of the document, and in an item sent by itself', async () => {
    const byDefault = withValue({ in: 'header', schema: { ...SCHEMAS.list, default: ['a,b'] } });

    expect((await requestOf(byDefault, {})).headers.get('value')).toBe('a,b');
    expect((await requestOf(withValue({ in: 'query' }), { value: ['a,b'] })).url).toContain('?value=a%2Cb');
    const matrix = withValue({ in: 'path', style: 'matrix', schema: { ...SCHEMAS.text, default: 'a;b' } });
    expect((await requestOf(matrix, {})).url).toMatch(/\/items\/;value=a%3Bb$/);
  });

  it.each<[string, Record<string, unknown>, unknown, string]>([
    ['null in a list', { in: 'query' }, [null], 'cannot be null'],
    ['a list in a list', { in: 'header' }, [['a']], 'cannot be an array'],
    ['an object in a list', { in: 'path' }, [{ a: 1 }], 'cannot be an object'],
    ['an empty item of a list in a header', { in: 'header' }, ['a', ''], 'cannot contain an empty text'],
    ['half of a surrogate pair', { in: 'query' }, '\ud800', 'contains a character that has no UTF-8 form'],
    [
      'a space in a cookie sent as it is',
      { in: 'cookie', style: 'cookie' },
      'a b',
      'contains characters a cookie cannot carry',
    ],
    [
      'a needless escape in such a cookie',
      { in: 'cookie', style: 'cookie' },
      '%61',
      'writes characters percent-encoded',
    ],
    [
      'an object nested deeper than 30 levels',
      { in: 'query', style: 'deepObject' },
      nestedObject(31),
      'nests deeper than 30',
    ],
    [
      'an object nested so deep that no walk through it ends',
      { in: 'query', style: 'deepObject' },
      nestedObject(100_000),
      'nests deeper than 30',
    ],
    ['an open quote in a list of a header', { in: 'header' }, ['"a', 'b"'], "cannot contain a '\"' that is not closed"],
    ['a quote closed by an escaped one', { in: 'header' }, ['"a\\"', 'b"'], "cannot contain a '\"' that is not closed"],
    [
      'an open quote in an object of a header',
      { in: 'header' },
      { a: '"b' },
      "cannot contain a '\"' that is not closed",
    ],
  ])('refuses %s', async (_case, parameter, value, problem) => {
    const refusal = await refusalOf(withValue(parameter), { value });

    expect(refusal).toBeInstanceOf(InvalidInputError);
    expect(refusal.message).toContain(`${parameter['in']} parameter 'value' ${problem}`);
    expect(refusal.message).toMatch(/\(operation 'op'\)$/);
  });

  it('refuses a field of a form that nests deeper than 30 levels', async () => {
    const encoding = { value: { style: 'deepObject', explode: true } };
    const schema = { type: 'object', properties: { value: SCHEMAS.any } };
    const content = { 'application/x-www-form-urlencoded': { schema, encoding } };

    for (const depth of [31, 100_000]) {
      const refusal = await refusalOf({ requestBody: { content } }, { value: nestedObject(depth) });
      expect(refusal).toBeInstanceOf(InvalidInputError);
      expect(refusal.message).toBe("body property 'value' nests deeper than 30 levels (operation 'op')");
    }
  });

  it.each<[string, unknown]>([
    ['an item of a list', ['a', '..']],
    ['an item that holds a slash', ['a/b']],
    ['a value of an object', { a: '..' }],
    ['a name of an object', { '..': 'a' }],
    ['an empty item', ['a', '']],
    ['an empty list', []],
  ])('refuses %s in a path as a path parameter of a text is', async (_case, value) => {
    const refusal = await refusalOf(withValue({ in: 'path' }), { value });

    expect(refusal).toBeInstanceOf(PublicMcpError);
    expect(refusal).toMatchObject({ code: 'INVALID_PATH_PARAMETER', statusCode: 400 });
  });

  it.each<[string, unknown]>([
    ['a line break in an item', ['a', 'b\r\nc: d']],
    ['a line break in a name', { 'a\nb': 'c' }],
    ['a character above U+00FF', '日'],
    ['a space at the end', 'a '],
  ])('refuses %s of a header', async (_case, value) => {
    const refusal = await refusalOf(withValue({ in: 'header' }), { value });

    expect(refusal).toBeInstanceOf(PublicMcpError);
    expect(refusal).toMatchObject({ code: 'INVALID_HEADER_VALUE', statusCode: 400 });
    expect(refusal.message).toMatch(/^Invalid header value for 'value': .* \(operation 'op'\)$/);
  });

  it.each<[string, Record<string, unknown>, string]>([
    [
      'a form',
      { content: { 'application/x-www-form-urlencoded': {} } },
      'is sent as a form, so it has to be an object',
    ],
    ['a text', { content: { 'text/plain': {} } }, "is sent as 'text/plain', so it has to be a text"],
  ])('refuses a list for a parameter sent as %s', async (_case, content, problem) => {
    const operation = { parameters: [{ name: 'value', in: 'query', ...content }] };

    expect((await refusalOf(operation, { value: ['a'] })).message).toBe(
      `query parameter 'value' ${problem} (operation 'op')`,
    );
  });

  describe('the names an exploded object gives', () => {
    const exploded = (place: string, style: string, other: string): DocumentedOperation => ({
      path: place === 'path' ? `/items/{value}{${other}}` : '/items',
      parameters: ['value', other].map((name) => ({
        name,
        in: place,
        style,
        explode: true,
        required: place === 'path',
        schema: SCHEMAS.any,
      })),
    });

    it.each([
      ['path', 'matrix'],
      ['query', 'form'],
      ['cookie', 'cookie'],
    ])('are refused in a %s when they are the name of another parameter', async (place, style) => {
      const operation = exploded(place, style, 'page');

      expect((await refusalOf(operation, { value: { page: 1 }, page: 2 })).message).toBe(
        `${place[0].toUpperCase()}${place.slice(1)} parameter 'value' cannot have a property ` +
          `that is sent as part of ${place} parameter 'page' (operation 'op')`,
      );
      await expect(requestOf(operation, { value: { size: 1 }, page: 2 })).resolves.toBeDefined();
    });

    it.each(['$Path', 'a b', 'a%20b', 'a;b'])('are refused in a cookie when they are %j', async (name) => {
      const refusal = await refusalOf(exploded('cookie', 'cookie', 'page'), { value: { [name]: 'x' } });

      expect(refusal.message).toContain(`cannot have a property named '${name}'`);
    });
  });

  it.each(['query', 'path', 'header', 'cookie'])(
    'refuses a field of a form in a %s parameter that some APIs read as another of its fields',
    async (place) => {
      const schema = { type: 'object', properties: { role: SCHEMAS.text } };
      const content = { 'application/x-www-form-urlencoded': { schema } };
      const form = {
        path: place === 'path' ? '/items/{value}' : '/items',
        parameters: [{ name: 'value', in: place, required: true, content }],
      };

      expect((await refusalOf(form, { value: { role: 'a', 'role[]': 'b' } })).message).toBe(
        `${place[0].toUpperCase()}${place.slice(1)} parameter 'value' cannot have a property 'role[]', ` +
          `which some APIs read as its property 'role' (operation 'op')`,
      );
      // The form is one text, so a name of its own needs to be no name of the place
      await expect(requestOf(form, { value: { role: 'a', '$size @': 'b' } })).resolves.toBeDefined();
    },
  );

  it('sends the names and values of an object as they are given where reserved characters stay', async () => {
    const operation = withValue({ in: 'query', explode: false, allowReserved: true });

    expect((await requestOf(operation, { value: { 'a/%3B': 'b/%2C;' } })).url).toContain('?value=a/%253B,b/%252C%3B');
  });

  it.each([
    ['https://user:s3cret@example.com/{version}', " '{version}'"],
    ['https://user:s3{cr}et@example.com', ''],
  ])('names the variable without a default of the server %s, and not its URL', async (url, variable) => {
    const tool = await toolOf({});
    tool.metadata.servers = [{ url }];

    expect(() => buildRequest(tool, {}, NO_CREDENTIALS, BASE_URL)).toThrow(
      new Error(`The server URL of operation 'op' has a variable${variable} without a default`),
    );
  });

  it.each([
    ['https://doc.example.com/?tenant=a', 'query'],
    ['https://doc.example.com/v1#top', 'fragment'],
  ])('names the operation whose server in the document, %s, has a %s, and not the URL', async (url, part) => {
    const tool = await toolOf({});
    tool.metadata.servers = [{ url }];

    expect(() => buildRequest(tool, {}, NO_CREDENTIALS, BASE_URL)).toThrow(
      new Error(`The server URL of operation 'op' has a ${part}, so no path can be added to it`),
    );
  });

  it.each<[string, Parameters<typeof requestOf>[0], Record<string, string>]>([
    ['its credential', { apiKeys: { key: { in: 'query', name: 'api_key' } } }, { api_key: 'k' }],
    ['the query in its path', { path: '/items?raw=1' }, {}],
  ])('names %s, which a query that is one value cannot carry', async (part, operation, query) => {
    const content = { 'application/json': { schema: {} } };
    const parameters = [{ name: 'filter', in: 'querystring', content }];
    const security = { ...NO_CREDENTIALS, query };

    await expect(requestOf({ ...operation, parameters }, { filter: [1] }, { security })).rejects.toThrow(
      new Error(`The query of operation 'op' cannot carry ${part}`),
    );
  });

  it.each(['/items//all', '/items/../all', '/%2E%2e/items', '/items/..;v=1', '/items/.%2E%3Bv=1/all', 'items'])(
    'names the path of the document %j, which is no path of the API',
    async (path) => {
      const tool = await toolOf({ path: '/items' });
      tool.metadata.path = path;

      expect(() => buildRequest(tool, {}, NO_CREDENTIALS, BASE_URL)).toThrow(
        `The path '${path}' of operation 'op' has to begin with '/', without an empty, '.' or '..' segment`,
      );
    },
  );

  it.each<[string, object]>([
    ['a property', { key: 'title' }],
    ['a second whole body', { key: 'body', wholeBody: true }],
  ])('names the operation whose mapper has the whole body beside %s', async (_case, entry) => {
    const tool = await toolOf({ method: 'post' });
    tool.mapper = [
      { inputKey: 'note', type: 'body', key: 'body', wholeBody: true },
      { inputKey: 'more', type: 'body', key: 'more', ...entry },
    ];

    expect(() => buildRequest(tool, { note: { size: 1 }, more: 'a' }, NO_CREDENTIALS, BASE_URL)).toThrow(
      new Error("The mapper of operation 'op' has an entry for the whole body beside another one for the body"),
    );
  });
});

function nestedObject(depth: number): object {
  let nested: object = { end: 'x' };
  for (let level = 0; level < depth; level++) nested = { in: nested };
  return nested;
}
