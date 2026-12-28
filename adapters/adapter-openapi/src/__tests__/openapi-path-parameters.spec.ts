import 'reflect-metadata';

import type { McpOpenAPITool } from 'mcp-from-openapi';
import type { OAS30 } from 'openapi-spec';

import { App, FrontMcpInstance, LogLevel, PublicMcpError, type DirectMcpServer } from '@frontmcp/sdk';

import OpenapiAdapter from '../openapi.adapter';
import { buildRequest, type BuildRequestOptions } from '../openapi.utils';

const BASE_URL = 'https://api.example.com/v1';
const noSecurity = { headers: {}, query: {}, cookies: {} };

function toolFor(path: string, keys: string[]): McpOpenAPITool {
  return {
    name: 'replyToTicket',
    description: 'Reply to a ticket',
    inputSchema: { type: 'object', properties: {} },
    mapper: keys.map((key) => ({ inputKey: key, type: 'path' as const, key, required: true })),
    metadata: { path, method: 'post', servers: [{ url: BASE_URL }] },
  };
}

function buildError(path: string, input: Record<string, unknown>, options?: BuildRequestOptions): unknown {
  try {
    buildRequest(toolFor(path, Object.keys(input)), input, noSecurity, BASE_URL, options);
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('path parameters in buildRequest', () => {
  it.each(['..', '.'])('refuses a path parameter equal to %j', (value) => {
    const error = buildError('/tickets/{id}/replies', { id: value });

    expect(error).toBeInstanceOf(PublicMcpError);
    expect((error as PublicMcpError).code).toBe('INVALID_PATH_PARAMETER');
  });

  it.each([
    ['/tickets/{id}/replies', { id: '' }],
    ['/users/{id}', { id: '' }],
    ['/repos/{owner}/{repo}', { owner: '', repo: 'api' }],
  ])('refuses an empty path parameter in %s', (path, input) => {
    const error = buildError(path, input);

    expect(error).toBeInstanceOf(PublicMcpError);
    expect((error as PublicMcpError).code).toBe('INVALID_PATH_PARAMETER');
    expect((error as PublicMcpError).getPublicMessage()).toBe(
      `Path parameter '${Object.keys(input)[0]}' of operation 'replyToTicket' cannot be empty`,
    );
  });

  it('sends a path parameter of one space, encoded, as before', () => {
    const { url } = buildRequest(toolFor('/tickets/{id}/replies', ['id']), { id: ' ' }, noSecurity, BASE_URL);

    expect(new URL(url).pathname).toBe('/v1/tickets/%20/replies');
  });

  it.each([
    ['/users/%3Bkind-{id}', '/users/%3Bkind-7'],
    ['/users/;kind={id}', '/users/;kind=7'],
    ['/users/.;kind={id}', '/users/.;kind=7'],
  ])('fills %j, whose own text starts the segment with a semicolon', (template, path) => {
    const { url } = buildRequest(toolFor(template, ['id']), { id: '7' }, noSecurity, BASE_URL);

    expect(url).toBe(`${BASE_URL}${path}`);
    expect(buildError(template, { id: ';7' })).toBeInstanceOf(PublicMcpError);
  });

  it.each([
    ['/users/\t{id}', '/users/7'],
    ['/users/{id}\n/replies', '/users/7/replies'],
    ['/users/{id} \t', '/users/7'],
    ['/users /{id}', '/users%20/7'],
  ])('fills %j, whose tabs, line breaks and last space are no part of a URL', (template, path) => {
    const { url } = buildRequest(toolFor(template, ['id']), { id: '7' }, noSecurity, BASE_URL);

    expect(url.replace(/ /g, '%20')).toBe(`${BASE_URL}${path}`);
  });

  it('refuses a matrix parameter behind a dot of the path, whose semicolon the value brings', () => {
    const tool = toolFor('/files/.{id}', ['id']);
    tool.mapper = [{ ...tool.mapper[0], style: 'matrix' }];

    expect(() => buildRequest(tool, { id: '7' }, noSecurity, BASE_URL)).toThrow(
      "Path parameter 'id' of operation 'replyToTicket' cannot be sent as the document describes it",
    );
  });

  it('refuses adjacent path parameters that together form a dot segment', () => {
    const error = buildError('/tickets/{a}{b}/replies', { a: '.', b: '.' });

    expect(error).toBeInstanceOf(PublicMcpError);
  });

  it('names the parameter in the refusal', () => {
    const error = buildError('/tickets/{id}/replies', { id: '..' });

    expect((error as PublicMcpError).getPublicMessage()).toBe(
      "Path parameter 'id' of operation 'replyToTicket' cannot be '.' or '..'",
    );
  });

  it.each(['..;', '..;v=1', '.;', '.;v=1', ';', ';v=1'])('refuses %j', (value) => {
    const error = buildError('/tickets/{id}/replies', { id: value });

    expect(error).toBeInstanceOf(PublicMcpError);
    expect((error as PublicMcpError).getPublicMessage()).toBe(
      "Path parameter 'id' of operation 'replyToTicket' cannot start with ';', '.;' or '..;'",
    );
  });

  it('refuses a matrix parameter after only a dot in its segment, and sends any other', () => {
    const matrixTool = (path: string) => {
      const tool = toolFor(path, ['id']);
      tool.mapper = [{ ...tool.mapper[0], style: 'matrix' as const }];
      return tool;
    };

    expect(() => buildRequest(matrixTool('/f/.{id}'), { id: '7' }, noSecurity, BASE_URL)).toThrow(PublicMcpError);
    expect(buildRequest(matrixTool('/f/{id}'), { id: '7' }, noSecurity, BASE_URL).url).toBe(`${BASE_URL}/f/;id=7`);
    expect(buildRequest(matrixTool('/f/v1.{id}'), { id: '7' }, noSecurity, BASE_URL).url).toBe(
      `${BASE_URL}/f/v1.;id=7`,
    );
  });

  it.each([
    ['...', '/v1/tickets/.../replies'],
    ['a;v=1', '/v1/tickets/a%3Bv%3D1/replies'],
    ['...;v', '/v1/tickets/...%3Bv/replies'],
    ['v1.2', '/v1/tickets/v1.2/replies'],
    ['%2e%2e', '/v1/tickets/%252e%252e/replies'],
    ['..%2Fadmin', '/v1/tickets/..%252Fadmin/replies'],
    [' .. ', '/v1/tickets/%20..%20/replies'],
    ['..\t', '/v1/tickets/..%09/replies'],
    ['.\n.', '/v1/tickets/.%0A./replies'],
  ])('sends %j encoded, not resolved as a dot segment', (value, pathname) => {
    const { url } = buildRequest(toolFor('/tickets/{id}/replies', ['id']), { id: value }, noSecurity, BASE_URL);

    expect(new URL(url).pathname).toBe(pathname);
  });

  it.each([
    [7, '/v1/tickets/7/replies'],
    [true, '/v1/tickets/true/replies'],
  ])('sends a non-string value %j as it did before', (value, pathname) => {
    const { url } = buildRequest(toolFor('/tickets/{id}/replies', ['id']), { id: value }, noSecurity, BASE_URL);

    expect(new URL(url).pathname).toBe(pathname);
  });

  it.each(['group/project', 'a/', '/', 'a\\b'])('refuses %j, naming the parameter and not the value', (value) => {
    const error = buildError('/tickets/{id}/replies', { id: value });

    expect(error).toBeInstanceOf(PublicMcpError);
    expect((error as PublicMcpError).code).toBe('INVALID_PATH_PARAMETER');
    expect((error as PublicMcpError).statusCode).toBe(400);
    expect((error as PublicMcpError).getPublicMessage()).toBe(
      "Path parameter 'id' of operation 'replyToTicket' cannot contain '/' or '\\'",
    );
  });

  it('refuses a slash in the default a left out parameter is sent with', () => {
    const tool = toolFor('/tickets/{id}/replies', ['id']);
    tool.inputSchema = { type: 'object', properties: { id: { type: 'string', default: 'group/project' } } };

    expect(() => buildRequest(tool, {}, noSecurity, BASE_URL)).toThrow("cannot contain '/' or '\\'");
  });

  it('refuses a slash in the JSON text of a parameter with a JSON media type', () => {
    const tool = toolFor('/tickets/{id}/replies', ['id']);
    tool.mapper = [{ ...tool.mapper[0], serialization: { contentType: 'application/json' } }];

    expect(() => buildRequest(tool, { id: { key: 'a/b' } }, noSecurity, BASE_URL)).toThrow(
      "cannot contain '/' or '\\'",
    );
    expect(buildRequest(tool, { id: { key: 'a' } }, noSecurity, BASE_URL).url).toBe(
      `${BASE_URL}/tickets/%7B%22key%22%3A%22a%22%7D/replies`,
    );
  });

  it('keeps a slash in query, header, cookie and body values, in the template and in the base URL', () => {
    const tool = toolFor('/v2/tickets/{id}', ['id']);
    tool.mapper = [
      ...tool.mapper,
      { inputKey: 'q', type: 'query', key: 'q', required: false },
      { inputKey: 'trace', type: 'header', key: 'X-Trace', required: false },
      { inputKey: 'session', type: 'cookie', key: 'session', required: false },
      { inputKey: 'file', type: 'body', key: 'file', required: false },
    ];
    const input = { id: '42', q: 'a/b\\c', trace: 'a/b\\c', session: 'a/b\\c', file: 'a/b\\c' };

    const { url, headers, rawBody } = buildRequest(tool, input, noSecurity, BASE_URL);

    expect(url).toBe(`${BASE_URL}/v2/tickets/42?q=a%2Fb%5Cc`);
    expect(headers.get('X-Trace')).toBe('a/b\\c');
    expect(headers.get('Cookie')).toBe('session=a%2Fb%5Cc');
    expect(rawBody).toEqual({ file: 'a/b\\c' });
  });

  describe('with allowPathSlashes', () => {
    it.each([
      ['group/project', '/v1/tickets/group%2Fproject/replies'],
      ['@scope/package', '/v1/tickets/%40scope%2Fpackage/replies'],
      ['a/b/v1.2', '/v1/tickets/a%2Fb%2Fv1.2/replies'],
      ['42', '/v1/tickets/42/replies'],
    ])('sends %j with each slash as %%2F', (value, pathname) => {
      const { url } = buildRequest(toolFor('/tickets/{id}/replies', ['id']), { id: value }, noSecurity, BASE_URL, {
        allowPathSlashes: true,
      });

      expect(new URL(url).pathname).toBe(pathname);
    });

    it.each([
      ['a\\b', "cannot contain '\\'"],
      ['a//b', "cannot have a segment that is empty, '.' or '..', or that starts with ';', '.;' or '..;'"],
      ['a/', "cannot have a segment that is empty, '.' or '..', or that starts with ';', '.;' or '..;'"],
      ['a/../b', "cannot have a segment that is empty, '.' or '..', or that starts with ';', '.;' or '..;'"],
      ['a/%2E%2e/b', "cannot have a segment that is empty, '.' or '..', or that starts with ';', '.;' or '..;'"],
      ['a/..;v=1/b', "cannot have a segment that is empty, '.' or '..', or that starts with ';', '.;' or '..;'"],
      ['..', "cannot be '.' or '..'"],
      ['', 'cannot be empty'],
    ])('refuses %j: %s', (value, problem) => {
      const error = buildError('/tickets/{id}/replies', { id: value }, { allowPathSlashes: true });

      expect(error).toBeInstanceOf(PublicMcpError);
      expect((error as PublicMcpError).code).toBe('INVALID_PATH_PARAMETER');
      expect((error as PublicMcpError).getPublicMessage()).toBe(
        `Path parameter 'id' of operation 'replyToTicket' ${problem}`,
      );
    });
  });

  it('builds an operation without path parameters under the base path', () => {
    const { url } = buildRequest(toolFor('/tickets', []), {}, noSecurity, BASE_URL);

    expect(url).toBe('https://api.example.com/v1/tickets');
  });

  it('keeps a template that names the same parameter twice', () => {
    const { url } = buildRequest(toolFor('/users/{id}/posts/{id}', ['id']), { id: 'u-1' }, noSecurity, BASE_URL);

    expect(url).toBe('https://api.example.com/v1/users/u-1/posts/u-1');
  });
});

const spec: OAS30.OpenAPIObject = {
  openapi: '3.0.3',
  info: { title: 'Desk', version: '1.0.0' },
  servers: [{ url: BASE_URL }],
  paths: {
    '/tickets/{id}/replies': {
      post: {
        operationId: 'replyToTicket',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'ok' } },
      },
    },
  },
};

describe('the path parameters of an OpenAPI tool', () => {
  const requestedUrls: string[] = [];
  const realFetch = global.fetch;
  let server: DirectMcpServer;

  async function deskServer(options: { allowPathSlashes?: boolean } = {}): Promise<DirectMcpServer> {
    @App({
      id: 'desk',
      name: 'Desk',
      adapters: [
        OpenapiAdapter.init({
          name: 'desk',
          baseUrl: BASE_URL,
          spec,
          staticAuth: { jwt: 'desk-token' },
          ...options,
        }),
      ],
    })
    class DeskApp {}

    return FrontMcpInstance.createDirect({
      info: { name: 'openapi-path-parameters', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
    });
  }

  beforeAll(async () => {
    global.fetch = (async (url: string | URL | Request) => {
      requestedUrls.push(String(url));
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    server = await deskServer();
  });

  afterAll(async () => {
    global.fetch = realFetch;
    await server.dispose();
  });

  beforeEach(() => {
    requestedUrls.length = 0;
  });

  it.each(['..', '.'])('sends nothing for an id of %j', async (id) => {
    const outcome = await server.callTool('replyToTicket', { id });

    expect(requestedUrls).toEqual([]);
    expect(outcome).toMatchObject({ isError: true, _meta: { code: 'INVALID_PATH_PARAMETER' } });
  });

  it('sends nothing for an empty id', async () => {
    const outcome = await server.callTool('replyToTicket', { id: '' });

    expect(requestedUrls).toEqual([]);
    expect(outcome).toMatchObject({ isError: true, _meta: { code: 'INVALID_PATH_PARAMETER' } });
  });

  it.each(['group/project', 'a\\b'])('sends nothing for an id of %j', async (id) => {
    const outcome = await server.callTool('replyToTicket', { id });

    expect(requestedUrls).toEqual([]);
    expect(outcome).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: "Path parameter 'id' of operation 'replyToTicket' cannot contain '/' or '\\'" }],
      _meta: { code: 'INVALID_PATH_PARAMETER' },
    });
  });

  it('sends a slash as %2F with allowPathSlashes, and still refuses a dot segment', async () => {
    const withSlashes = await deskServer({ allowPathSlashes: true });
    try {
      const sent = await withSlashes.callTool('replyToTicket', { id: 'group/project' });
      const refused = await withSlashes.callTool('replyToTicket', { id: 'group/../project' });

      expect(sent.isError).toBeFalsy();
      expect(refused).toMatchObject({ isError: true, _meta: { code: 'INVALID_PATH_PARAMETER' } });
      expect(requestedUrls).toEqual(['https://api.example.com/v1/tickets/group%2Fproject/replies']);
    } finally {
      await withSlashes.dispose();
    }
  });

  it.each([
    ['..%2Fadmin', 'https://api.example.com/v1/tickets/..%252Fadmin/replies'],
    ['%2e%2e', 'https://api.example.com/v1/tickets/%252e%252e/replies'],
  ])('sends %j encoded, as before', async (id, url) => {
    await server.callTool('replyToTicket', { id });

    expect(requestedUrls).toEqual([url]);
  });
});
