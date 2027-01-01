/**
 * Query parameters are serialized by their OpenAPI 3 `style` and `explode`: with the default `form` style and
 * `explode: true` a list is `ids=1&ids=2`. A space is `%20`, and the brackets of `deepObject` are `%5B` and `%5D`.
 */
import type { McpOpenAPITool, ParameterMapper } from 'mcp-from-openapi';

import { buildRequest } from '../openapi.utils';

type JsonSchema = McpOpenAPITool['inputSchema'];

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
      ['form, explode: false', { style: 'form', explode: false }, '?ids=1,2'],
      ['explode: false without a style', { explode: false }, '?ids=1,2'],
      ['spaceDelimited (unexploded by default)', { style: 'spaceDelimited' }, '?ids=1%202'],
      ['spaceDelimited, explode: false', { style: 'spaceDelimited', explode: false }, '?ids=1%202'],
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
      ['form, explode: false', { style: 'form', explode: false }, '?ids=status,open,currency,USD'],
      ['spaceDelimited', { style: 'spaceDelimited' }, '?ids=status%20open%20currency%20USD'],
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

    it('refuses a nested object, which only deepObject has a form for', () => {
      const filter = { amount: { gte: 1 } };

      expect(() => queryOf({}, filter)).toThrow("query parameter 'ids' cannot be an object");
      expect(queryOf({ style: 'deepObject' }, filter)).toBe('?ids%5Bamount%5D%5Bgte%5D=1');
    });

    it('compares the names in each nested object with the others of that object', () => {
      const deep = { style: 'deepObject' };

      expect(queryOf(deep, { min: { size: 1 }, max: { size: 2 } })).toBe(
        '?ids%5Bmin%5D%5Bsize%5D=1&ids%5Bmax%5D%5Bsize%5D=2',
      );
      expect(() => queryOf(deep, { min: { size: 1, Size: 2 } })).toThrow(
        "cannot have a property 'Size', which some APIs read as its property 'size'",
      );
      expect(() => queryOf(deep, { min: { 7: 1, '07': 2 } })).toThrow(
        "cannot have a property '07', which some APIs read as its property '7'",
      );
    });

    it('takes a name in brackets of up to 8,192 characters', () => {
      const search = (length: number) =>
        queryOf({ style: 'deepObject' }, { a: { ['b'.repeat(length - 'ids[a][]'.length)]: 1 } });

      expect([...new URLSearchParams(search(8_192)).keys()][0]).toHaveLength(8_192);
      expect(() => search(8_193)).toThrow(
        "query parameter 'ids' is too long: a name in it has more than 8192 characters (operation 'listInvoices')",
      );
    });

    it('takes names in brackets that come to about four million characters', () => {
      const search = (count: number) => {
        const values = Object.fromEntries(Array.from({ length: count }, (_, i) => [`n${1_000 + i}`, 1]));
        return queryOf({ style: 'deepObject' }, { ['a'.repeat(4_000)]: values });
      };

      expect(search(1_000).split('&')).toHaveLength(1_000);
      expect(() => search(1_100)).toThrow(
        "query parameter 'ids' is too long: its names come to more than 4194304 characters (operation 'listInvoices')",
      );
    });
  });

  it('sends a primitive as one pair, whatever the style', () => {
    expect(queryOf({}, 7)).toBe('?ids=7');
    expect(queryOf({ style: 'pipeDelimited', explode: false }, 'a b')).toBe('?ids=a%20b');
  });

  it.each([
    ['of a parameter that takes only a text', { type: 'string' as const }, { explode: false }],
    ['of an exploded parameter that takes a list too', { type: ['string' as const, 'array' as const] }, {}],
  ])('sends a text with a comma %s as it is', (_case, ids, style) => {
    const tool: McpOpenAPITool = {
      name: 'listInvoices',
      description: 'List invoices',
      inputSchema: { type: 'object', properties: { ids } },
      mapper: [{ inputKey: 'ids', key: 'ids', type: 'query', ...style }],
      metadata: { path: '/invoices', method: 'get', servers: [{ url: BASE_URL }] },
    };

    expect(new URL(buildRequest(tool, { ids: 'a,b' }, NO_SECURITY, BASE_URL).url).search).toBe('?ids=a%2Cb');
  });

  it.each<[string, JsonSchema, unknown, string]>([
    ['a text', { oneOf: [{ type: 'string' }, { type: 'array' }], default: 'id,name' }, 'id,name', '?ids=id%2Cname'],
    ['a list', { type: 'array', default: ['id,name', 'tag'] }, ['id,name', 'tag'], '?ids=id%2Cname,tag'],
    ['an object', { type: 'object', default: { sort: 'id,name' } }, { sort: 'id,name' }, '?ids=sort,id%2Cname'],
    [
      'a text a combined schema gives',
      { allOf: [{ type: ['string', 'array'], default: 'id,name' }] },
      'id,name',
      '?ids=id%2Cname',
    ],
  ])('sends the default of the document as it is: %s that holds the delimiter', (_case, ids, value, expected) => {
    const tool: McpOpenAPITool = {
      name: 'listInvoices',
      description: 'List invoices',
      inputSchema: { type: 'object', properties: { ids } },
      mapper: [{ inputKey: 'ids', key: 'ids', type: 'query', explode: false }],
      metadata: { path: '/invoices', method: 'get', servers: [{ url: BASE_URL }] },
    };

    expect(new URL(buildRequest(tool, { ids: value }, NO_SECURITY, BASE_URL).url).search).toBe(expected);
  });

  it('sends a parameter defined with a JSON media type as its JSON text', () => {
    const search = queryOf({ serialization: { contentType: 'application/json' } }, { tag: 'news' });

    expect(new URLSearchParams(search).get('ids')).toBe('{"tag":"news"}');
  });

  it('still refuses an exploded object property named like a security query parameter', () => {
    const security = { headers: {}, query: { api_key: 'secret' }, cookies: {} };

    expect(() => queryOf({}, { api_key: 'from-the-model' }, security)).toThrow(
      "Query parameter 'ids' cannot have a property that is sent as part of query parameter 'api_key'",
    );
  });

  describe('beside other query parameters', () => {
    const page: ParameterMapper = { inputKey: 'page', key: 'page', type: 'query', required: false };
    const filter = (mapper: Partial<ParameterMapper>): ParameterMapper => ({
      inputKey: 'filter',
      key: 'filter',
      type: 'query',
      required: false,
      ...mapper,
    });

    function searchOf(
      mapper: ParameterMapper[],
      input: Record<string, unknown>,
      filterSchema: McpOpenAPITool['inputSchema'] = { type: 'object' },
    ): string {
      const tool: McpOpenAPITool = {
        name: 'listInvoices',
        description: 'List invoices',
        inputSchema: { type: 'object', properties: { filter: filterSchema } },
        mapper,
        metadata: { path: '/invoices', method: 'get', servers: [{ url: BASE_URL }] },
      };
      return new URL(buildRequest(tool, input, NO_SECURITY, BASE_URL).url).search;
    }

    it('sends the properties of an exploded object that no other parameter is named like', () => {
      expect(searchOf([filter({}), page], { filter: { status: 'open', pages: 3 }, page: 2 })).toBe(
        '?status=open&pages=3&page=2',
      );
    });

    it('sends a deepObject property named like another parameter, which stays inside its own name', () => {
      expect(searchOf([page, filter({ style: 'deepObject' })], { filter: { page: 3 }, page: 2 })).toBe(
        '?page=2&filter%5Bpage%5D=3',
      );
    });

    it('sends two parameters whose names differ only in case', () => {
      const upperCasePage: ParameterMapper = { ...page, inputKey: 'Page', key: 'Page' };

      expect(searchOf([page, upperCasePage], { page: 1, Page: 2 })).toBe('?page=1&Page=2');
    });

    it('sends an unexploded object whose property is named like another parameter as one value', () => {
      expect(searchOf([page, filter({ explode: false })], { filter: { page: 3 }, page: 2 })).toBe(
        '?page=2&filter=page,3',
      );
    });

    it('sends the property of a name in brackets beside a parameter for another property of it', () => {
      const pageNumber: ParameterMapper = { ...page, key: 'page[number]' };
      const input = { page: 1, filter: { 'page[size]': 10 } };

      expect(searchOf([pageNumber, filter({})], input)).toBe('?page%5Bnumber%5D=1&page%5Bsize%5D=10');
    });

    it.each<[string, string[]]>([
      ['a range', ['filter[created][gte]', 'filter[created][lte]']],
      ['two ranges', ['created[gte]', 'created[lte]', 'updated[gte]']],
      ['the lines of an order', ['line_items[0][price]', 'line_items[0][quantity]', 'line_items[1][price]']],
      ['the pages of two lists', ['pages[orders][size]', 'pages[orders][number]', 'pages[invoices][size]']],
      ['a list below a name', ['filter[status][]', 'filter[currency][]']],
      ['names with dots', ['user.name', 'user.mail', 'address.geo.lat', 'address.geo.lon']],
      ['names with other marks', ['created-after', 'created_before', '$top', 'x:tag', 'größe', 'Sort by']],
    ])('sends the undeclared names of %s', (_case, names) => {
      const input = Object.fromEntries(names.map((name, index) => [name, String(index)]));
      const sent = new URLSearchParams(searchOf([filter({}), page], { filter: input, page: 2 }));

      expect([...sent]).toEqual([...Object.entries(input), ['page', '2']]);
    });

    it.each<[string, string, string]>([
      ['a parameter', 'filter[created][gte]', 'filter[created][lte]'],
      ['a parameter for a list item', 'line_items[0][price]', 'line_items[0][quantity]'],
      ['a parameter with dots', 'user.name', 'user.mail'],
    ])('sends a name of two levels beside %s for the other half', (_case, key, property) => {
      const other: ParameterMapper = { ...page, key };
      const declared = { type: 'object' as const, properties: { [property]: {} } };
      const input = { page: 'a', filter: { [property]: 'b' } };

      const expected = [
        [key, 'a'],
        [property, 'b'],
      ];
      expect([...new URLSearchParams(searchOf([other, filter({})], input))]).toEqual(expected);
      expect([...new URLSearchParams(searchOf([other, filter({})], input, declared))]).toEqual(expected);
    });

    it('sends an undeclared name beside a declared one for another part of the same name', () => {
      const declared = { type: 'object' as const, properties: { 'created[gte]': {} } };
      const input = { filter: { 'created[gte]': '1', 'created[lte]': '2' } };

      expect(searchOf([filter({})], input, declared)).toBe('?created%5Bgte%5D=1&created%5Blte%5D=2');
    });

    it('sends an undeclared deepObject property whose name is a number beside a declared one', () => {
      const declared = { type: 'object' as const, properties: { size: {}, 7: {} } };
      const search = (properties: Record<string, unknown>) =>
        searchOf([filter({ style: 'deepObject' })], { filter: properties }, declared);

      expect(search({ size: 1, 2024: 'x' })).toBe('?filter%5B2024%5D=x&filter%5Bsize%5D=1');
      expect(() => search({ '07': 'x' })).toThrow(
        "cannot have a property '07', which some APIs read as its property '7'",
      );
    });

    it('sends two declared properties whose names differ only in case', () => {
      const declared = { type: 'object' as const, properties: { sort: {}, Sort: {} } };

      expect(searchOf([filter({})], { filter: { sort: 'id', Sort: 'desc' } }, declared)).toBe('?sort=id&Sort=desc');
    });

    it('sends the items of a list an object names one by one', () => {
      expect(searchOf([filter({})], { filter: { 'ids[0]': 'a', 'ids[1]': 'b' } })).toBe('?ids%5B0%5D=a&ids%5B1%5D=b');
    });
  });
});
