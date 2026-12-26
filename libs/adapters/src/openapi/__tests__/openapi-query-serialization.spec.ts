/**
 * Query parameters are serialized by their OpenAPI 3 `style` and `explode`.
 *
 * Up to 1.11.0 every array was sent comma-joined (`ids=1%2C2`), even with the default `form` style
 * and `explode: true`, where OpenAPI sends `ids=1&ids=2`, and an object was refused.
 */
import type { McpOpenAPITool, ParameterMapper } from 'mcp-from-openapi';

import type { OnLeftOut } from '../openapi.injected-places';
import { buildRequest, requestOf } from '../openapi.utils';

type InputSchema = NonNullable<McpOpenAPITool['inputSchema']>;

const NO_SECURITY = { headers: {}, query: {}, cookies: {} };
const BASE_URL = 'https://api.example.com';

function queryOf(mapper: Partial<ParameterMapper>, value: unknown, security = NO_SECURITY): string {
  const tool: McpOpenAPITool = {
    name: 'listInvoices',
    description: 'List invoices',
    inputSchema: { type: 'object', properties: {} },
    mapper: [{ inputKey: 'param', key: 'ids', type: 'query', required: false, ...mapper }],
    metadata: { path: '/invoices', method: 'get', servers: [{ url: BASE_URL }] },
  };
  return new URL(buildRequest(tool, { param: value }, security, BASE_URL).url).search;
}

describe('buildRequest query serialization', () => {
  describe('an array', () => {
    it.each([
      ['no style or explode (form, exploded)', {}, '?ids=1&ids=2'],
      ['form, explode: true', { style: 'form', explode: true }, '?ids=1&ids=2'],
      ['explode: true without a style', { explode: true }, '?ids=1&ids=2'],
      ['form, explode: false', { style: 'form', explode: false }, '?ids=1%2C2'],
      ['explode: false without a style', { explode: false }, '?ids=1%2C2'],
      ['spaceDelimited (unexploded by default)', { style: 'spaceDelimited' }, '?ids=1+2'],
      ['spaceDelimited, explode: false', { style: 'spaceDelimited', explode: false }, '?ids=1+2'],
      ['pipeDelimited (unexploded by default)', { style: 'pipeDelimited' }, '?ids=1%7C2'],
      ['pipeDelimited, explode: false', { style: 'pipeDelimited', explode: false }, '?ids=1%7C2'],
      ['spaceDelimited, explode: true', { style: 'spaceDelimited', explode: true }, '?ids=1&ids=2'],
      ['pipeDelimited, explode: true', { style: 'pipeDelimited', explode: true }, '?ids=1&ids=2'],
    ])('with %s', (_case, mapper, expected) => {
      expect(queryOf(mapper, [1, 2])).toBe(expected);
    });

    it('is read back item by item when exploded', () => {
      expect(new URLSearchParams(queryOf({}, ['a,b', 'c'])).getAll('ids')).toEqual(['a,b', 'c']);
    });

    it('sends nothing when empty and exploded', () => {
      expect(queryOf({}, [])).toBe('');
    });

    it('refuses an item that is itself an array or an object', () => {
      expect(() => queryOf({}, [[1, 2]])).toThrow("query parameter 'ids' cannot be an array");
      expect(() => queryOf({}, [{ id: 1 }])).toThrow("query parameter 'ids' cannot be an object");
    });
  });

  describe('an object', () => {
    const filter = { status: 'open', currency: 'USD' };

    it.each([
      ['no style or explode (form, exploded)', {}, '?status=open&currency=USD'],
      ['null for both', { style: null, explode: null } as unknown as ParameterMapper, '?status=open&currency=USD'],
      ['form, explode: false', { style: 'form', explode: false }, '?ids=status%2Copen%2Ccurrency%2CUSD'],
      ['spaceDelimited', { style: 'spaceDelimited' }, '?ids=status+open+currency+USD'],
      ['pipeDelimited', { style: 'pipeDelimited' }, '?ids=status%7Copen%7Ccurrency%7CUSD'],
      ['deepObject', { style: 'deepObject', explode: true }, '?ids%5Bstatus%5D=open&ids%5Bcurrency%5D=USD'],
    ])('with %s', (_case, mapper, expected) => {
      expect(queryOf(mapper, filter)).toBe(expected);
    });

    it('sends deepObject properties as name[property]', () => {
      const params = new URLSearchParams(queryOf({ style: 'deepObject', explode: true }, filter));

      expect([...params.entries()]).toEqual([
        ['ids[status]', 'open'],
        ['ids[currency]', 'USD'],
      ]);
    });

    it('leaves out a property that is undefined', () => {
      expect(queryOf({}, { status: 'open', currency: undefined })).toBe('?status=open');
    });

    it('refuses a nested object', () => {
      expect(() => queryOf({ style: 'deepObject' }, { amount: { gte: 1 } })).toThrow(
        "query parameter 'ids' cannot be an object",
      );
    });
  });

  describe('an object beside other query parameters', () => {
    /** The query of a tool with these parameters, whose key is the name of their input. */
    function queryBeside(
      object: Partial<ParameterMapper>,
      schema: InputSchema,
      others: string[],
      input: Record<string, unknown>,
      onLeftOut?: OnLeftOut,
      credentials: Record<string, string> = { api_key: 'secret' },
    ): string[] {
      const mapper = [object, ...others.map((key) => ({ key }))].map(
        ({ key = 'filter', ...rest }): ParameterMapper => ({
          inputKey: key,
          key,
          type: 'query',
          required: false,
          ...rest,
        }),
      );
      const tool: McpOpenAPITool = {
        name: 'listInvoices',
        description: 'List invoices',
        inputSchema: { type: 'object', properties: { [mapper[0].inputKey]: schema } },
        mapper,
        metadata: { path: '/invoices', method: 'get', servers: [{ url: BASE_URL }] },
      };
      const security = { ...NO_SECURITY, query: credentials };
      const { url } = requestOf(tool, input, security, BASE_URL, {}, onLeftOut);
      return [...new URL(url).searchParams.entries()].map((pair) => pair.join('='));
    }
    const open: InputSchema = { type: 'object', additionalProperties: true };

    it('sends an operator on a field that is a parameter too', () => {
      const filter = { 'created[gte]': '2026-01-01', 'price.gt': 5, status: 'open' };

      expect(queryBeside({}, open, ['created', 'price'], { filter, price: 7 })).toEqual([
        'created[gte]=2026-01-01',
        'price.gt=5',
        'status=open',
        'price=7',
        'api_key=secret',
      ]);
    });

    it('sends a property its schema declares, also when it is a parameter too', () => {
      const paging: InputSchema = { type: 'object', properties: { limit: { type: 'integer' } } };

      for (const schema of [paging, { allOf: [paging] }, { anyOf: [paging, open] }]) {
        expect(queryBeside({}, schema, ['limit'], { filter: { limit: 5 } })).toEqual(['limit=5', 'api_key=secret']);
      }
    });

    it.each<[string, InputSchema, Record<string, unknown>]>([
      ['requires', { type: 'object', properties: { api_key: {} }, required: ['api_key'] }, { api_key: 'a' }],
      ['requires of some objects', { ...open, anyOf: [{ required: ['api_key'] }, {}] }, { api_key: 'a' }],
      ['has a default for', { type: 'object', properties: { API_KEY: { default: 'd' } } }, { API_KEY: 'd' }],
      ['has a default for in a part', { allOf: [{ properties: { API_KEY: { default: 'd' } } }] }, { API_KEY: 'd' }],
      ['has in the default of the object', { ...open, default: { API_KEY: ['d'] } }, { API_KEY: ['d'] }],
    ])('leaves out a property the document %s, where a credential has its name', (_case, schema, given) => {
      const onLeftOut = jest.fn();

      for (const told of [onLeftOut, undefined]) {
        const sent = queryBeside({}, schema, [], { filter: { size: 1, ...given } }, told);

        expect(sent.join() === 'size=1,api_key=secret').toBe(true);
      }
      expect(onLeftOut.mock.calls).toEqual([
        [
          { inputKey: 'filter', property: Object.keys(given)[0] },
          'the value is left out, because the server sends a credential of that name',
        ],
      ]);
    });

    it('names the credential that a property has the name of', () => {
      const credentials = { first: 'a', second: 'b' };

      expect(() => queryBeside({}, open, [], { filter: { second: 'c' } }, undefined, credentials)).toThrow(
        "Query parameter collision: 'second'",
      );
    });

    it('sends the properties of a deepObject beside a parameter of nearly its name', () => {
      const page = { key: 'page', style: 'deepObject', explode: true } as const;

      expect(queryBeside(page, open, ['Page', 'size'], { page: { size: 1 }, Page: 2, size: 3 })).toEqual([
        'page[size]=1',
        'Page=2',
        'size=3',
        'api_key=secret',
      ]);
    });
  });

  it('sends a primitive as one pair, whatever the style', () => {
    expect(queryOf({}, 7)).toBe('?ids=7');
    expect(queryOf({ style: 'pipeDelimited', explode: false }, 'a b')).toBe('?ids=a+b');
  });

  it('sends a parameter defined with a JSON media type as its JSON text', () => {
    const search = queryOf({ serialization: { contentType: 'application/json' } }, { tag: 'news' });

    expect(new URLSearchParams(search).get('ids')).toBe('{"tag":"news"}');
  });

  it('still refuses an exploded object property named like a security query parameter', () => {
    const security = { headers: {}, query: { api_key: 'secret' }, cookies: {} };

    expect(() => queryOf({}, { api_key: 'from-the-model' }, security)).toThrow(/Query parameter collision: 'api_key'/);
  });
});
