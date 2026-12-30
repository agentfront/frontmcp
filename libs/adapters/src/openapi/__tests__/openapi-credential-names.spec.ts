/**
 * A credential keeps the header and the cookie it is sent in: a parameter of the operation does not take its name. How a
 * cookie credential is written, and that a request goes to the server of the base address.
 */
import type { McpOpenAPITool, ParameterMapper } from 'mcp-from-openapi';

import OpenapiAdapter from '../openapi.adapter';
import type { OpenApiAdapterOptions } from '../openapi.types';
import { requestOf as adapterRequestOf, buildRequest, type BuildRequestOptions } from '../openapi.utils';
import { createMockLogger } from './fixtures';

const BASE = 'https://api.example.com/v1';
const parameter = (type: 'header' | 'cookie', key: string, extra: Partial<ParameterMapper> = {}) =>
  ({ inputKey: 'value', type, key, ...extra }) as ParameterMapper;

function toolWith(mapper: ParameterMapper[], path = '/items', properties: object = {}): McpOpenAPITool {
  const metadata = { path, method: 'get' };
  return { name: 'listItems', mapper, metadata, inputSchema: { type: 'object', properties } } as McpOpenAPITool;
}
const requestOf = (
  tool: McpOpenAPITool,
  input: Record<string, unknown>,
  security: { headers?: Record<string, string>; cookies?: Record<string, string> } = {},
  options?: BuildRequestOptions,
  onLeftOut?: Parameters<typeof adapterRequestOf>[5],
) =>
  adapterRequestOf(tool, input, { headers: {}, query: {}, cookies: {}, ...security }, BASE, options ?? {}, onLeftOut);

const inHeader = { headers: { 'X-Api-Key': 'server' } };
const inCookie = { cookies: { sid: 'server' } };

describe('a parameter with the name of a credential', () => {
  const leaveOutInput = "cannot be set in a call, because the server sends it: leave out the input 'value'";
  const leaveOutCookie = "cannot have the cookie 'sid', because the server sends it: leave it out";

  it.each([
    [parameter('header', 'x-api-key'), 'mine', inHeader, leaveOutInput],
    [parameter('cookie', 'sid'), 'mine', inCookie, leaveOutInput],
    [parameter('cookie', 'sid'), 'mine', { headers: { Cookie: 'sid=server' } }, leaveOutInput],
    [parameter('header', 'Cookie'), 'theme=dark; sid=mine', inCookie, leaveOutCookie],
    [parameter('header', 'Cookie', { required: true }), 'sid=mine', inCookie, leaveOutCookie],
  ])('is refused when the caller chose to give it, with what to change: %j', (mapper, value, security, problem) => {
    const code = `INVALID_${mapper.type.toUpperCase()}_PARAMETER`;

    expect(() => requestOf(toolWith([mapper]), { value }, security)).toThrow(
      expect.objectContaining({ code, message: expect.stringContaining(problem) }),
    );
  });

  it.each([
    ['x-api-key', parameter('header', 'X-Api-Key', { required: true }), inHeader, 'server'],
    ['cookie', parameter('cookie', 'sid', { required: true }), inCookie, 'sid=server'],
  ])('is left out with a note when the document requires it: %s', (header, mapper, security, sent) => {
    const leftOut = jest.fn();

    const request = requestOf(toolWith([mapper]), { value: 'mine' }, security, undefined, leftOut);

    expect(request.headers.get(header)).toBe(sent);
    expect(leftOut).toHaveBeenCalledWith(
      { inputKey: 'value' },
      expect.stringContaining('the server sends a credential'),
    );
  });

  it('is not sent with its default', () => {
    const tool = toolWith([parameter('header', 'X-Api-Key', { required: true })], '/items', {
      value: { type: 'string', default: 'from the document' },
    });

    expect(requestOf(tool, {}, inHeader).headers.get('x-api-key')).toBe('server');
    expect(requestOf(tool, {}).headers.get('x-api-key')).toBe('from the document');
  });

  it('is sent beside a credential of another name', () => {
    const tool = toolWith([parameter('header', 'Cookie')]);

    expect(requestOf(tool, { value: 'theme=dark' }, inCookie).headers.get('cookie')).toBe('theme=dark; sid=server');
  });
});

describe('the credential of a cookie', () => {
  const security = { cookies: { sid: 'dGVzdA==' } };

  it('is percent-encoded, or as it is given with rawCookieCredentials', () => {
    const cookieWith = (options?: BuildRequestOptions) =>
      requestOf(toolWith([]), {}, security, options).headers.get('cookie');

    expect(cookieWith()).toBe('sid=dGVzdA%3D%3D');
    expect(cookieWith({ rawCookieCredentials: true })).toBe('sid=dGVzdA==');
  });

  it('fails without its text where a cookie cannot carry it', () => {
    for (const sid of ['secret word', 'a;b', 'a,b', 'a"b', 'a\\b', 'a\nb', '\u00e9']) {
      const build = () => requestOf(toolWith([]), {}, { cookies: { sid } }, { rawCookieCredentials: true });
      expect(build).toThrow(/^The credential for the cookie 'sid' has characters a cookie cannot carry/);
    }
  });

  it.each([
    [undefined, 'dGVzdA==', 1],
    [undefined, 'plain', 0],
    [false, 'dGVzdA==', 0],
    [true, 'dGVzdA==', 0],
  ])('is named once when the encoding changes it: %s, %s', async (rawCookieCredentials, apiKey, count) => {
    const fetched = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}));
    const logger = createMockLogger();
    try {
      const adapter = new OpenapiAdapter({
        name: 'shop',
        baseUrl: BASE,
        logger,
        staticAuth: { apiKey },
        rawCookieCredentials,
        spec: {
          openapi: '3.0.3',
          info: { title: 'Shop', version: '1.0.0' },
          components: { securitySchemes: { Session: { type: 'apiKey', in: 'cookie', name: 'sid' } } },
          security: [{ Session: [] }],
          paths: { '/items': { get: { operationId: 'listItems', responses: { '200': { description: 'ok' } } } } },
        },
      } as unknown as OpenApiAdapterOptions);
      const [tool] = (await adapter.fetch()).tools ?? [];
      const call = (tool as unknown as () => (input: object, context: object) => Promise<unknown>)();
      await call({}, { context: { authInfo: {} } });
      await call({}, { context: { authInfo: {} } });

      const lines = logger.warn.mock.calls.map(([line]) => String(line));
      expect(lines.filter((line) => line.includes('rawCookieCredentials: true'))).toHaveLength(count);
      expect(lines.join()).not.toContain(apiKey);
    } finally {
      fetched.mockRestore();
    }
  });
});

describe('the server of a request', () => {
  it.each(['.other.example/items', '@other.example/items', ':8443/items'])(
    'is that of the base address: %s',
    (path) => {
      const build = () =>
        buildRequest(toolWith([], path), {}, { headers: {}, query: {}, cookies: {} }, 'https://api.example.com');

      expect(build).toThrow("The path of operation 'listItems' leads to another server than its base address");
    },
  );
});
