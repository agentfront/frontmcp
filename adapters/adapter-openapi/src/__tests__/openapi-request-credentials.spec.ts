/** The credentials of a request `buildRequest` builds: how they are sent, and that no input is sent under their name. */

import type { McpOpenAPITool, ParameterLocation } from 'mcp-from-openapi';

import { isClientFacingError, PublicMcpError, type FrontMcpContext } from '@frontmcp/sdk';

import { resolveToolSecurity } from '../openapi.security';
import type { OpenApiAdapterOptions } from '../openapi.types';
import { buildRequest } from '../openapi.utils';
import { BASE_URL, NO_CREDENTIALS, requestOf, targetOf, toolOf } from './operation.fixture';

const KEYS = {
  header: { in: 'header' as const, name: 'X-Key' },
  query: { in: 'query' as const, name: 'api_key' },
  cookie: { in: 'cookie' as const, name: 'sid' },
};
const SECURITY = { headers: { 'X-Key': 'h k' }, query: { api_key: 'q k&=' }, cookies: { sid: 's/1==' } };

/** A tool of a bundle can have a parameter with the name of a credential; one made from a document has none. */
async function toolWithParameter(type: ParameterLocation, key: string): Promise<McpOpenAPITool> {
  const tool = await toolOf({ apiKeys: KEYS });
  tool.mapper.push({ inputKey: 'mine', type, key });
  return tool;
}

describe('buildRequest credentials', () => {
  it('sends each in its place: a cookie as it is, a query percent-encoded', async () => {
    const operation = { apiKeys: KEYS, parameters: [{ name: 'lang', in: 'cookie', schema: {} }] };
    const request = await requestOf(operation, { lang: 'en' }, { security: SECURITY });

    expect(targetOf(request)).toBe('/items?api_key=q%20k%26%3D');
    expect(request.headers.get('X-Key')).toBe('h k');
    expect(request.headers.get('Cookie')).toBe('lang=en; sid=s/1==');
  });

  it('adds one to a whole query that is a form', async () => {
    const content = { 'application/x-www-form-urlencoded': { schema: { type: 'object' } } };
    const operation = { apiKeys: KEYS, parameters: [{ name: 'filter', in: 'querystring', content }] };

    expect(targetOf(await requestOf(operation, { filter: { a: 1 } }, { security: SECURITY }))).toBe(
      '/items?a=1&api_key=q+k%26%3D',
    );
    await expect(requestOf(operation, { filter: { 'api_key[]': 1 } }, { security: SECURITY })).rejects.toThrow(
      "Query parameter 'filter' cannot have a property that is sent as part of query parameter 'api_key'",
    );
  });

  it('refuses the query parameter of the input that has its name', async () => {
    const tool = await toolWithParameter('query', 'api_key');

    expect(() => buildRequest(tool, { mine: 'x' }, SECURITY, BASE_URL)).toThrow("Query parameter collision: 'api_key'");
    expect(() => buildRequest(tool, {}, SECURITY, BASE_URL)).not.toThrow();
  });

  it('sends the cookies of the input beside one for the header Cookie', async () => {
    const style = { in: 'cookie', style: 'cookie', schema: {} };
    const operation = {
      apiKeys: { session: { in: 'header' as const, name: 'Cookie' } },
      parameters: ['prefs', 'lang'].map((name) => ({ ...style, name })),
    };
    const security = { ...NO_CREDENTIALS, headers: { Cookie: 'sid=s1; theme=dark' } };

    const { headers } = await requestOf(operation, { prefs: { size: 1 }, lang: 'en' }, { security });
    expect(headers.get('Cookie')).toBe('sid=s1; theme=dark; size=1; lang=en');
  });

  it('sends such a parameter when the request has no credential', async () => {
    const tool = await toolWithParameter('header', 'x-key');

    expect(buildRequest(tool, { mine: 'x' }, NO_CREDENTIALS, BASE_URL).headers.get('X-Key')).toBe('x');
  });

  it.each<[string, object, string]>([
    ['cookie', { cookies: { sid: 'a;b' } }, "The credential for cookie 'sid' of operation 'op' contains characters"],
    [
      'header',
      { headers: { 'X-Key': 'a\nb' } },
      "The credential for header 'X-Key' of operation 'op' contains control",
    ],
    ['list', { query: { api_key: ['a'] } }, "security query parameter 'api_key' cannot be an array"],
  ])('refuses a %s it cannot send, without its value', async (_case, credential, message) => {
    const security = { ...NO_CREDENTIALS, ...credential };
    const refusal: Error = await requestOf({ apiKeys: KEYS }, {}, { security }).then(
      () => new Error('sent'),
      (error: Error) => error,
    );

    expect(refusal.message).toContain(message);
    expect(refusal.message).not.toMatch(/a;b|a\nb/);
    expect(isClientFacingError(refusal)).toBe(false);
  });

  it('leaves out one its resolver names without a value', async () => {
    const security = {
      headers: { 'X-Key': undefined },
      query: { api_key: null },
      cookies: {},
    } as unknown as typeof SECURITY;
    const request = await requestOf({ apiKeys: KEYS }, {}, { security });

    expect(targetOf(request)).toBe('/items');
    expect(request.headers.has('X-Key')).toBe(false);
  });

  it.each<[keyof typeof KEYS, string, string]>([
    ['header', 'k\u65e5', 'contains characters a header cannot carry'],
    ['cookie', 'a;b', 'contains characters a cookie cannot carry'],
  ])('answers a credential of the input that a %s cannot carry', async (scheme, value, problem) => {
    const tool = await toolOf({ apiKeys: { [scheme]: KEYS[scheme] } });
    const options = { baseUrl: 'https://api.example.com', generateOptions: { includeSecurityInInput: true } };
    const { inputKey } = tool.mapper[0];

    const refusal = resolveToolSecurity(tool, {} as FrontMcpContext, options as OpenApiAdapterOptions, {
      input: { [inputKey]: value },
    });

    await expect(refusal).rejects.toBeInstanceOf(PublicMcpError);
    await expect(refusal).rejects.toMatchObject({
      code: 'INVALID_HEADER_VALUE',
      message: `Invalid value for '${inputKey}': ${problem}`,
    });
  });
});
