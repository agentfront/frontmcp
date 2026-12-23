/**
 * OpenAPI utility functions tests
 */

import type { McpOpenAPITool } from 'mcp-from-openapi';

import { applyAdditionalHeaders, buildRequest, parseResponse } from '../openapi.utils';
import { mockFetchError, mockFetchSuccess } from './fixtures';

describe('OpenapiAdapter - Utilities', () => {
  describe('buildRequest', () => {
    it('should build GET request with path parameters', () => {
      const tool: McpOpenAPITool = {
        name: 'getUser',
        description: 'Get user',
        inputSchema: { type: 'object', properties: {} },
        mapper: [
          {
            inputKey: 'id',
            type: 'path',
            key: 'id',
            required: true,
          },
        ],
        metadata: {
          path: '/users/{id}',
          method: 'get',
          servers: [{ url: 'https://api.example.com' }],
        },
      };

      const input = { id: 'user-123' };
      const security = { headers: {}, query: {}, cookies: {} };

      const result = buildRequest(tool, input, security, 'https://api.example.com');

      expect(result.url).toBe('https://api.example.com/users/user-123');
      expect(result.headers.get('accept')).toBe('application/json');
    });

    it('should build POST request with body parameters', () => {
      const tool: McpOpenAPITool = {
        name: 'createUser',
        description: 'Create user',
        inputSchema: { type: 'object', properties: {} },
        mapper: [
          {
            inputKey: 'name',
            type: 'body',
            key: 'name',
            required: true,
          },
          {
            inputKey: 'email',
            type: 'body',
            key: 'email',
            required: true,
          },
        ],
        metadata: {
          path: '/users',
          method: 'post',
          servers: [{ url: 'https://api.example.com' }],
        },
      };

      const input = { name: 'John Doe', email: 'john@example.com' };
      const security = { headers: {}, query: {}, cookies: {} };

      const result = buildRequest(tool, input, security, 'https://api.example.com');

      expect(result.url).toBe('https://api.example.com/users');
      expect(result.rawBody).toEqual({ name: 'John Doe', email: 'john@example.com' });
      expect(result.body).toBe('{"name":"John Doe","email":"john@example.com"}');
      expect(result.headers.get('content-type')).toBe('application/json');
    });

    it('keeps a body property named __proto__ as the body own field, not its prototype', () => {
      const tool: McpOpenAPITool = {
        name: 'saveSettings',
        description: 'Save settings',
        inputSchema: { type: 'object', properties: {} },
        mapper: [{ inputKey: 'proto', type: 'body', key: '__proto__', required: true }],
        metadata: { path: '/settings', method: 'post', servers: [{ url: 'https://api.example.com' }] },
      };
      const security = { headers: {}, query: {}, cookies: {} };

      const result = buildRequest(tool, { proto: { polluted: true } }, security, 'https://api.example.com');

      expect(Object.getPrototypeOf(result.rawBody)).toBe(Object.prototype);
      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
      expect(result.body).toBe('{"__proto__":{"polluted":true}}');
    });

    it('leaves out an optional body property named __proto__ that the input does not have', () => {
      const tool: McpOpenAPITool = {
        name: 'patchSettings',
        description: 'Patch settings',
        inputSchema: { type: 'object', properties: {} },
        mapper: [
          { inputKey: 'name', type: 'body', key: 'name', required: true },
          { inputKey: '__proto__', type: 'body', key: '__proto__', required: false },
        ],
        metadata: { path: '/settings', method: 'patch', servers: [{ url: 'https://api.example.com' }] },
      };
      const security = { headers: {}, query: {}, cookies: {} };

      const result = buildRequest(tool, { name: 'dark' }, security, 'https://api.example.com');

      expect(result.body).toBe('{"name":"dark"}');
    });

    it('should build request with query parameters', () => {
      const tool: McpOpenAPITool = {
        name: 'searchUsers',
        description: 'Search users',
        inputSchema: { type: 'object', properties: {} },
        mapper: [
          {
            inputKey: 'query',
            type: 'query',
            key: 'q',
            required: true,
          },
          {
            inputKey: 'limit',
            type: 'query',
            key: 'limit',
            required: false,
          },
        ],
        metadata: {
          path: '/users/search',
          method: 'get',
          servers: [{ url: 'https://api.example.com' }],
        },
      };

      const input = { query: 'john', limit: 10 };
      const security = { headers: {}, query: {}, cookies: {} };

      const result = buildRequest(tool, input, security, 'https://api.example.com');

      expect(result.url).toContain('q=john');
      expect(result.url).toContain('limit=10');
    });

    it('should include security headers', () => {
      const tool: McpOpenAPITool = {
        name: 'getProtected',
        description: 'Get protected',
        inputSchema: { type: 'object', properties: {} },
        mapper: [],
        metadata: {
          path: '/protected',
          method: 'get',
          servers: [{ url: 'https://api.example.com' }],
        },
      };

      const input = {};
      const security = {
        headers: { Authorization: 'Bearer token-123' },
        query: {},
        cookies: {},
      };

      const result = buildRequest(tool, input, security, 'https://api.example.com');

      expect(result.headers.get('Authorization')).toBe('Bearer token-123');
    });

    it('should include security query parameters', () => {
      const tool: McpOpenAPITool = {
        name: 'getWithApiKey',
        description: 'Get with API key',
        inputSchema: { type: 'object', properties: {} },
        mapper: [],
        metadata: {
          path: '/api/data',
          method: 'get',
          servers: [{ url: 'https://api.example.com' }],
        },
      };

      const input = {};
      const security = {
        headers: {},
        query: { api_key: 'key-123' },
        cookies: {},
      };

      const result = buildRequest(tool, input, security, 'https://api.example.com');

      expect(result.url).toContain('api_key=key-123');
    });

    it('should throw error for missing required parameters', () => {
      const tool: McpOpenAPITool = {
        name: 'getUser',
        description: 'Get user',
        inputSchema: { type: 'object', properties: {} },
        mapper: [
          {
            inputKey: 'id',
            type: 'path',
            key: 'id',
            required: true,
          },
        ],
        metadata: {
          path: '/users/{id}',
          method: 'get',
          servers: [{ url: 'https://api.example.com' }],
        },
      };

      const input = {}; // Missing required 'id'
      const security = { headers: {}, query: {}, cookies: {} };

      expect(() => {
        buildRequest(tool, input, security, 'https://api.example.com');
      }).toThrow(/Required.*parameter.*'id'.*is missing/);
    });

    it('should throw error if path parameters are unresolved', () => {
      const tool: McpOpenAPITool = {
        name: 'getUser',
        description: 'Get user',
        inputSchema: { type: 'object', properties: {} },
        mapper: [],
        metadata: {
          path: '/users/{id}', // {id} never gets replaced
          method: 'get',
          servers: [{ url: 'https://api.example.com' }],
        },
      };

      const input = {};
      const security = { headers: {}, query: {}, cookies: {} };

      expect(() => {
        buildRequest(tool, input, security, 'https://api.example.com');
      }).toThrow(/Failed to resolve all path parameters/);
    });

    it('should skip security parameters in mapper', () => {
      const tool: McpOpenAPITool = {
        name: 'getProtected',
        description: 'Get protected',
        inputSchema: { type: 'object', properties: {} },
        mapper: [
          {
            inputKey: 'auth',
            type: 'header',
            key: 'Authorization',
            required: true,
            security: {
              scheme: 'BearerAuth',
              type: 'http',
              httpScheme: 'bearer',
            },
          },
        ],
        metadata: {
          path: '/protected',
          method: 'get',
          servers: [{ url: 'https://api.example.com' }],
        },
      };

      const input = { auth: 'should-be-ignored' };
      const security = { headers: {}, query: {}, cookies: {} };

      const result = buildRequest(tool, input, security, 'https://api.example.com');

      // Security parameters should not be processed from input
      expect(result.headers.get('Authorization')).toBeNull();
    });

    it('sends a header parameter defined with a JSON media type as its JSON text', () => {
      const tool: McpOpenAPITool = {
        name: 'search',
        description: 'Search',
        inputSchema: { type: 'object', properties: {} },
        mapper: [
          {
            inputKey: 'X-Filter',
            type: 'header',
            key: 'X-Filter',
            serialization: { contentType: 'application/json' },
          },
        ],
        metadata: {
          path: '/search',
          method: 'get',
          servers: [{ url: 'https://api.example.com' }],
        },
      };
      const security = { headers: {}, query: {}, cookies: {} };

      const result = buildRequest(tool, { 'X-Filter': { a: 1 } }, security, 'https://api.example.com');

      expect(result.headers.get('X-Filter')).toBe('{"a":1}');
    });

    describe('a parameter defined with a JSON media type', () => {
      const security = { headers: {}, query: {}, cookies: {} };

      function toolWith(
        location: 'query' | 'header',
        required: boolean,
        contentType?: string,
        specDefault?: unknown,
      ): McpOpenAPITool {
        return {
          name: 'search',
          description: 'Search',
          inputSchema: {
            type: 'object',
            properties: { filter: specDefault === undefined ? {} : { default: specDefault } },
          },
          mapper: [
            {
              inputKey: 'filter',
              type: location,
              key: location === 'header' ? 'X-Filter' : 'filter',
              required,
              ...(contentType && { serialization: { contentType } }),
            },
          ],
          metadata: { path: '/search', method: 'get', servers: [{ url: 'https://api.example.com' }] },
        };
      }

      function queryFilter(tool: McpOpenAPITool, input: Record<string, unknown>): string | null {
        return new URL(buildRequest(tool, input, security, 'https://api.example.com').url).searchParams.get('filter');
      }

      it('writes non-ASCII characters of a header value as \\u escapes, the same JSON value', () => {
        const tool = toolWith('header', false, 'application/json');

        const headerValue = buildRequest(
          tool,
          { filter: { name: '日本 é' } },
          security,
          'https://api.example.com',
        ).headers.get('X-Filter');

        expect(headerValue).toBe('{"name":"\\u65e5\\u672c \\u00e9"}');
        expect(JSON.parse(headerValue ?? '')).toEqual({ name: '日本 é' });
      });

      it('sends an explicit null as the JSON text null, required or not', () => {
        expect(queryFilter(toolWith('query', true, 'application/json'), { filter: null })).toBe('null');
        expect(queryFilter(toolWith('query', false, 'application/json'), { filter: null })).toBe('null');
      });

      it('sends a null spec default of a required parameter the input leaves out as null', () => {
        expect(queryFilter(toolWith('query', true, 'application/json', null), {})).toBe('null');
      });

      it('still drops a null for an optional ordinary parameter and refuses it for a required one', () => {
        expect(queryFilter(toolWith('query', false), { filter: null })).toBeNull();
        expect(() => queryFilter(toolWith('query', true), { filter: null })).toThrow(
          "Required query parameter 'filter' (input: 'filter') is missing",
        );
      });
    });
  });

  describe('applyAdditionalHeaders', () => {
    it('should add additional headers', () => {
      const headers = new Headers();
      applyAdditionalHeaders(headers, {
        'X-API-Key': 'test-key',
        'X-Custom-Header': 'custom-value',
      });

      expect(headers.get('X-API-Key')).toBe('test-key');
      expect(headers.get('X-Custom-Header')).toBe('custom-value');
    });

    it('should handle undefined additional headers', () => {
      const headers = new Headers();
      applyAdditionalHeaders(headers, undefined);

      // Headers should remain empty - verify no headers were added
      expect(headers.has('any-key')).toBe(false);
    });

    it('should override existing headers', () => {
      const headers = new Headers({ 'X-API-Key': 'old-key' });
      applyAdditionalHeaders(headers, { 'X-API-Key': 'new-key' });

      expect(headers.get('X-API-Key')).toBe('new-key');
    });
  });

  describe('parseResponse', () => {
    it('should parse JSON responses with structured format', async () => {
      const mockData = { id: 'user-123', name: 'John' };
      const response = await mockFetchSuccess(mockData);

      const result = await parseResponse(response);

      expect(result).toEqual({ status: 200, ok: true, data: mockData });
    });

    it('should handle text responses with structured format', async () => {
      const response = {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/plain' }),
        text: () => Promise.resolve('Hello World'),
      } as Response;

      const result = await parseResponse(response);

      expect(result).toEqual({ status: 200, ok: true, data: 'Hello World' });
    });

    it('should handle invalid JSON gracefully with structured format', async () => {
      const response = {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: () => Promise.resolve('not valid json{'),
      } as Response;

      // Invalid JSON should be returned as text without logging to console
      const result = await parseResponse(response);

      expect(result).toEqual({ status: 200, ok: true, data: 'not valid json{' });
    });

    it('should return structured error for HTTP 404', async () => {
      const response = await mockFetchError(404, 'Not Found');

      const result = await parseResponse(response);

      expect(result).toEqual({
        status: 404,
        ok: false,
        data: 'Not Found',
        error: 'Not Found',
      });
    });

    it('should return structured error for 401 Unauthorized', async () => {
      const response = await mockFetchError(401, 'Unauthorized');

      const result = await parseResponse(response);

      expect(result).toEqual({
        status: 401,
        ok: false,
        data: 'Unauthorized',
        error: 'Unauthorized',
      });
    });

    it('should return structured error for 500 Internal Server Error', async () => {
      const response = await mockFetchError(500, 'Internal Server Error');

      const result = await parseResponse(response);

      expect(result).toEqual({
        status: 500,
        ok: false,
        data: 'Internal Server Error',
        error: 'Internal Server Error',
      });
    });

    it('should extract error message from JSON response body', async () => {
      const response = {
        ok: false,
        status: 400,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: () => Promise.resolve(JSON.stringify({ message: 'Invalid input parameter' })),
      } as Response;

      const result = await parseResponse(response);

      expect(result).toEqual({
        status: 400,
        ok: false,
        data: { message: 'Invalid input parameter' },
        error: 'Invalid input parameter',
      });
    });
  });
});
