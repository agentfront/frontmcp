/**
 * The OpenAPI adapter's errors follow FrontMCP's error contract (#1704): an argument of the wrong shape is
 * `InvalidInputError` (`INVALID_INPUT`, its message public, never the value), not a plain `Error` masked as
 * `TOOL_EXECUTION_ERROR`; a value the server's own security config supplies stays internal; an upstream failure's
 * `_meta` carries `code` (`OPENAPI_UPSTREAM_ERROR`) and `status`, no `errorCode`.
 */
import 'reflect-metadata';

import type { McpOpenAPITool } from 'mcp-from-openapi';
import type { OAS30 } from 'openapi-spec';

import { App, FrontMcpInstance, InvalidInputError, isClientFacingError, LogLevel, toMcpAnswer } from '@frontmcp/sdk';

import OpenapiAdapter from '../openapi.adapter';
import { OpenApiRedirectNotFollowedError, OpenApiUpstreamError } from '../openapi.errors';
import { buildRequest } from '../openapi.utils';

const NO_SECURITY = { headers: {}, query: {}, cookies: {} };

function toolWith(mapper: McpOpenAPITool['mapper'], path = '/test'): McpOpenAPITool {
  return {
    name: 'testTool',
    description: 'Test tool',
    inputSchema: { type: 'object', properties: {} },
    mapper,
    metadata: { path, method: 'get', servers: [{ url: 'https://api.example.com' }] },
  } as McpOpenAPITool;
}

function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a throw');
}

describe('OpenAPI argument shape problems', () => {
  it.each<[string, McpOpenAPITool, Record<string, unknown>, RegExp]>([
    [
      'a list in a list for a path parameter',
      toolWith([{ inputKey: 'id', key: 'id', type: 'path', required: true }], '/users/{id}'),
      { id: [[1, 2]] },
      /^path parameter 'id' cannot be an array \(operation 'testTool'\)$/,
    ],
    [
      'an object in an object for a header',
      toolWith([{ inputKey: 'h', key: 'X-H', type: 'header', required: true }]),
      { h: { a: { b: 1 } } },
      /^header parameter 'X-H' cannot be an object \(operation 'testTool'\)$/,
    ],
    [
      'an object for a cookie',
      toolWith([{ inputKey: 's', key: 'session', type: 'cookie', required: true }]),
      { s: { a: 1 } },
      /^cookie parameter 'session' cannot be an object \(operation 'testTool'\)$/,
    ],
    [
      'a missing required parameter',
      toolWith([{ inputKey: 'q', key: 'q', type: 'query', required: true }]),
      {},
      /^Required query parameter 'q' \(input: 'q'\) is missing/,
    ],
    [
      'a path parameter left unresolved',
      toolWith([{ inputKey: 'id', key: 'id', type: 'path', required: false }], '/users/{id}'),
      {},
      /^Failed to resolve all path parameters in \/users\/\{id\}/,
    ],
  ])('%s is INVALID_INPUT', (_case, tool, input, message) => {
    const error = thrownBy(() => buildRequest(tool, input, NO_SECURITY, 'https://api.example.com'));

    expect(error).toBeInstanceOf(InvalidInputError);
    expect(error).toMatchObject({ code: 'INVALID_INPUT', isPublic: true, message: expect.stringMatching(message) });
  });

  it('answers INVALID_INPUT with its message in production, not a masked TOOL_EXECUTION_ERROR', () => {
    const tool = toolWith([{ inputKey: 'id', key: 'id', type: 'path', required: true }], '/users/{id}');
    const error = thrownBy(() => buildRequest(tool, { id: { nested: {} } }, NO_SECURITY, 'https://api.example.com'));

    const answer = toMcpAnswer(error, { method: 'tools/call', stage: 'execute', isDevelopment: false });

    expect(answer).toMatchObject({
      outcome: 'result',
      result: {
        isError: true,
        content: [{ text: expect.stringMatching(/^path parameter 'id' cannot be an object/) }],
        _meta: { code: 'INVALID_INPUT' },
      },
    });
  });

  it('names the parameter and what is wrong, never the value', () => {
    const tool = toolWith([{ inputKey: 'h', key: 'X-H', type: 'header', required: true }]);
    const error = thrownBy(() =>
      buildRequest(tool, { h: [{ token: 'caller-value' }] }, NO_SECURITY, 'https://api.example.com'),
    );

    expect((error as Error).message).toBe("header parameter 'X-H' cannot be an object (operation 'testTool')");
  });

  it('answers a value an inputTransforms injector put in a header without that value', async () => {
    const injectedSecret = 'tenant-secret-from-the-server';
    const spec: OAS30.OpenAPIObject = {
      openapi: '3.0.0',
      info: { title: 'Tenants', version: '1.0.0' },
      servers: [{ url: 'https://api.example.com' }],
      paths: {
        '/tenant': {
          get: {
            operationId: 'getTenant',
            parameters: [{ name: 'tenant', in: 'header', required: true, schema: {} }],
            responses: { '200': { description: 'ok' } },
          },
        },
      },
    };

    @App({
      id: 'tenants',
      name: 'Tenants',
      adapters: [
        OpenapiAdapter.init({
          name: 'tenants',
          baseUrl: 'https://api.example.com',
          spec,
          inputTransforms: {
            perTool: { getTenant: [{ inputKey: 'tenant', inject: () => [{ token: injectedSecret }] }] },
          },
        }),
      ],
    })
    class TenantsApp {}

    const server = await FrontMcpInstance.createDirect({
      info: { name: 'openapi-injected-shape', version: '1.0.0' },
      apps: [TenantsApp],
      logging: { level: LogLevel.Off },
    });
    try {
      const refusal = await server.callTool('getTenant', {});

      expect(refusal).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: "header parameter 'tenant' cannot be an object (operation 'getTenant')" }],
        _meta: { code: 'INVALID_INPUT' },
      });
      expect(JSON.stringify(refusal)).not.toContain(injectedSecret);
    } finally {
      await server.dispose();
    }
  });

  it("keeps an object in the server's own security query internal", () => {
    const security = { headers: {}, query: { key: { secret: 'x' } as unknown as string }, cookies: {} };
    const error = thrownBy(() => buildRequest(toolWith([]), {}, security, 'https://api.example.com'));

    expect(isClientFacingError(error)).toBe(false);
    expect((error as Error).message).toBe("security query parameter 'key' cannot be an object");
  });
});

describe('OpenAPI upstream error classes', () => {
  it('OpenApiUpstreamError is public, with the upstream status as public data', () => {
    const error = new OpenApiUpstreamError('getUser', 404);

    expect({ code: error.code, isPublic: error.isPublic, data: error.publicData() }).toEqual({
      code: 'OPENAPI_UPSTREAM_ERROR',
      isPublic: true,
      data: { status: 404 },
    });
  });

  it('OpenApiRedirectNotFollowedError carries the redirect status', () => {
    expect(new OpenApiRedirectNotFollowedError('getUser', 302).publicData()).toEqual({ status: 302 });
  });
});
