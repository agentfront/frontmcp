/** `buildRequest` sends each parameter as the OpenAPI document describes it: its place, style, media type and default. */

import { buildRequest } from '../openapi.utils';
import { BASE_URL, NO_CREDENTIALS, requestOf, targetOf, toolOf, type DocumentedOperation } from './operation.fixture';

const COLORS = ['blue', 'black'];
const COLOR = { R: 100, G: 200 };

/** An operation with the parameter `color`. */
function withColor(parameter: { in: string; [field: string]: unknown }): DocumentedOperation {
  const path = parameter.in === 'path' ? '/items/{color}/end' : '/items';
  const schema = 'content' in parameter ? {} : { schema: {} };
  return { path, parameters: [{ name: 'color', required: true, ...schema, ...parameter }] };
}

describe('buildRequest parameters', () => {
  // The table of the OpenAPI Specification, "Style Examples"
  it.each<[string, Record<string, unknown>, unknown, string]>([
    ['a list', {}, COLORS, 'blue,black'],
    ['an object', {}, COLOR, 'R,100,G,200'],
    ['an exploded object', { explode: true }, COLOR, 'R=100,G=200'],
    ['a label', { style: 'label' }, 'blue', '.blue'],
    ['a list as a label', { style: 'label' }, COLORS, '.blue,black'],
    ['an exploded list as a label', { style: 'label', explode: true }, COLORS, '.blue.black'],
    ['an exploded object as a label', { style: 'label', explode: true }, COLOR, '.R=100.G=200'],
    ['a matrix parameter', { style: 'matrix' }, 'blue', ';color=blue'],
    ['a list as a matrix parameter', { style: 'matrix' }, COLORS, ';color=blue,black'],
    ['an exploded list as matrix parameters', { style: 'matrix', explode: true }, COLORS, ';color=blue;color=black'],
    ['an exploded object as matrix parameters', { style: 'matrix', explode: true }, COLOR, ';R=100;G=200'],
    ['a list with a space', {}, ['light blue', 'é'], 'light%20blue,%C3%A9'],
    ['a text with allowReserved, percent-encoded once', { allowReserved: true }, 'a;b=c%25', 'a%3Bb%3Dc%2525'],
  ])('sends %s in the path', async (_case, parameter, value, expected) => {
    const request = await requestOf(withColor({ in: 'path', ...parameter }), { color: value });

    expect(targetOf(request)).toBe(`/items/${expected}/end`);
  });

  it.each<[string, Record<string, unknown>, unknown, string]>([
    ['a text with a space', {}, 'a b', '?color=a%20b'],
    ['a text of characters a query carries as they are', {}, '(1)*!~', '?color=(1)*!~'],
    ['an empty list', { explode: false }, [], ''],
    [
      'an object as deepObject',
      { style: 'deepObject' },
      { R: 1, tags: ['a', 'b'] },
      '?color%5BR%5D=1&color%5Btags%5D=a&color%5Btags%5D=b',
    ],
    [
      'an object in an object as deepObject',
      { style: 'deepObject' },
      { size: { gte: 5 } },
      '?color%5Bsize%5D%5Bgte%5D=5',
    ],
    ['an object without values and spaces between them', { style: 'spaceDelimited', explode: false }, {}, '?color='],
    ['an object without values and pipes between them', { style: 'pipeDelimited', explode: false }, {}, '?color='],
    ['reserved characters with allowReserved', { allowReserved: true }, 'a/b:c?d,e', '?color=a/b:c?d,e'],
    [
      'what ends a pair with allowReserved',
      { allowReserved: true },
      'a&b=c+d#e;f%41',
      '?color=a%26b%3Dc%2Bd%23e%3Bf%2541',
    ],
    ['a form', { content: { 'application/x-www-form-urlencoded': {} } }, COLOR, '?color=R%3D100%26G%3D200'],
    ['a text with a media type', { content: { 'text/plain': {} } }, 'a b', '?color=a%20b'],
  ])('sends %s in the query', async (_case, parameter, value, expected) => {
    const request = await requestOf(withColor({ in: 'query', ...parameter }), { color: value });

    expect(targetOf(request)).toBe(`/items${expected}`);
  });

  it.each<[string, Record<string, unknown>, unknown, string]>([
    ['a list', {}, COLORS, 'blue,black'],
    ['an object', {}, COLOR, 'R,100,G,200'],
    ['an exploded object', { explode: true }, COLOR, 'R=100,G=200'],
    ['JSON', { content: { 'application/json': {} } }, { name: 'é' }, '{"name":"\\u00e9"}'],
    ['a text with allowReserved as it is', { allowReserved: true }, 'a;b 50%25', 'a;b 50%25'],
    ['a list of quoted texts', {}, ['"a"', 'W/"b"'], '"a",W/"b"'],
  ])('sends %s in a header', async (_case, parameter, value, expected) => {
    const { headers } = await requestOf(withColor({ in: 'header', ...parameter }), { color: value });

    expect(headers.get('color')).toBe(expected);
  });

  it.each<[string, Record<string, unknown>, unknown, string]>([
    ['a text, percent-encoded', {}, 'a b;c', 'color=a%20b%3Bc'],
    ['a list', { explode: false }, COLORS, 'color=blue,black'],
    ['a text of the style cookie as it is', { style: 'cookie' }, 'a=b/c', 'color=a=b/c'],
    ['a text of the style cookie with allowReserved', { style: 'cookie', allowReserved: true }, 'a%20b', 'color=a%20b'],
    ['a list of the style cookie', { style: 'cookie' }, COLORS, 'color=blue; color=black'],
    ['an object of the style cookie', { style: 'cookie' }, COLOR, 'R=100; G=200'],
    ['JSON, percent-encoded', { content: { 'application/json': {} } }, { a: 1 }, 'color=%7B%22a%22%3A1%7D'],
  ])('sends %s in a cookie', async (_case, parameter, value, expected) => {
    const { headers } = await requestOf(withColor({ in: 'cookie', ...parameter }), { color: value });

    expect(headers.get('cookie')).toBe(expected);
  });

  it('sends a form in a cookie, percent-encoded as a whole', async () => {
    const color = { theme: 'x&size=1', tags: ['a b', 'c'] };
    const form = withColor({ in: 'cookie', content: { 'application/x-www-form-urlencoded': {} } });
    const cookie = (await requestOf(form, { color })).headers.get('cookie') ?? '';
    const [name, value, ...rest] = cookie.split('=');

    expect([name, rest]).toEqual(['color', []]);
    expect([...new URLSearchParams(decodeURIComponent(value))]).toEqual([
      ['theme', 'x&size=1'],
      ['tags', 'a b'],
      ['tags', 'c'],
    ]);
  });

  it.each(['Cookie', 'cookie'])('sends the cookies beside a header parameter %s', async (key) => {
    const tool = await toolOf(withColor({ in: 'cookie' }));
    tool.mapper.push({ inputKey: 'more', type: 'header', key });

    const { headers } = buildRequest(tool, { color: 'blue', more: 'size=1' }, NO_CREDENTIALS, BASE_URL);
    expect(headers.get('cookie')).toBe('size=1; color=blue');
  });

  describe('the whole query', () => {
    const wholeQuery = (mediaType: string, schema: object = {}): DocumentedOperation => ({
      parameters: [{ name: 'filter', in: 'querystring', required: true, content: { [mediaType]: { schema } } }],
    });

    it('is a form of the object', async () => {
      const request = await requestOf(wholeQuery('application/x-www-form-urlencoded', { type: 'object' }), {
        filter: { name: 'a b', tags: ['x', 'y'], left: null },
      });

      expect(targetOf(request)).toBe('/items?name=a+b&tags=x&tags=y');
    });

    it('has a pair for each item of a list, an object as its JSON text', async () => {
      const request = await requestOf(wholeQuery('application/x-www-form-urlencoded', { type: 'object' }), {
        filter: { sort: [{ by: 'a' }, 'b', 1] },
      });

      expect([...new URL(request.url).searchParams]).toEqual([
        ['sort', '{"by":"a"}'],
        ['sort', 'b'],
        ['sort', '1'],
      ]);
    });

    it('is the text of the value in another media type', async () => {
      const request = await requestOf(wholeQuery('application/json', { type: 'object' }), { filter: { a: 1 } });

      expect(targetOf(request)).toBe('/items?%7B%22a%22%3A1%7D');
    });
  });

  it.each(['path', 'query', 'header', 'cookie'])(
    'sends the default of a required %s parameter the input leaves out',
    async (place) => {
      const parameter = { in: place, schema: { type: 'string', default: 'std' } };
      const { url, headers } = await requestOf(withColor(parameter), {});

      expect(`${url} ${headers.get('color')} ${headers.get('cookie')}`).toContain('std');
    },
  );

  it('fills in the defaults of the variables of a server', async () => {
    const tool = await toolOf(withColor({ in: 'query' }));
    const variables = { region: { default: 'eu' }, version: { default: 'v2' } };
    tool.metadata.servers = [{ url: 'https://{region}.example.com/{version}', variables }];

    const { url } = buildRequest(tool, { color: 'x' }, NO_CREDENTIALS, '');
    expect(url).toBe('https://eu.example.com/v2/items?color=x');
  });
});
