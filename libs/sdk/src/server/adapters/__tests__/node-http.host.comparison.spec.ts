// The comparison allows the native host flat form fields, and nothing else, for a form body (#1539).
import { gzipSync } from 'node:zlib';

import { flatFormFields, nativeOutcomeDifference } from './node-http.host.comparison';
import type { Answer, Exchange } from './node-http.host.parity';

const formPost: Exchange = {
  method: 'POST',
  path: '/mcp?q=1',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: 'a=1&b[c]=2&a=3',
};

const routeAnswer = (seen: Record<string, unknown>): Answer => ({
  status: 200,
  headers: {},
  body: JSON.stringify({ route: 'POST /mcp', params: {}, query: { q: '1' }, ...seen }),
});

const expressAnswer = routeAnswer({ body: { a: ['1', '3'], b: { c: '2' } } });

describe('nativeOutcomeDifference for a form body', () => {
  it('reads the flat fields of a form body, decoded', () => {
    expect(flatFormFields(formPost)).toEqual({ a: ['1', '3'], 'b[c]': '2' });
    expect(
      flatFormFields({
        ...formPost,
        headers: { ...formPost.headers, 'content-encoding': 'gzip' },
        body: gzipSync('__proto__=1'),
      }),
    ).toEqual(JSON.parse('{"__proto__":"1"}'));
  });

  it('accepts the native host answering with the flat fields', () => {
    const native = routeAnswer({ body: { a: ['1', '3'], 'b[c]': '2' } });

    expect(nativeOutcomeDifference(formPost, native, expressAnswer)).toBeUndefined();
  });

  it.each([
    ['other fields', routeAnswer({ body: { a: '1' } })],
    ['the nested fields', routeAnswer({ body: { a: ['1', '3'], b: { c: '2' } } })],
    ['another query', routeAnswer({ query: { q: '2' }, body: { a: ['1', '3'], 'b[c]': '2' } })],
    ['other params', routeAnswer({ params: { id: '1' }, body: { a: ['1', '3'], 'b[c]': '2' } })],
  ])('reports the native host answering with %s', (_name, native) => {
    expect(nativeOutcomeDifference(formPost, native, expressAnswer)).toBeDefined();
  });
});
