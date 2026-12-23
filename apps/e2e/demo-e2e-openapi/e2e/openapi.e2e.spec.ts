/**
 * E2E Tests for OpenAPI Adapter
 *
 * Tests the OpenAPI adapter that generates MCP tools from an OpenAPI spec.
 * Uses MockAPIServer to provide both the OpenAPI spec and mock API responses.
 * Uses @frontmcp/testing McpTestClient for clean, type-safe MCP interactions.
 */
import { expect, McpTestClient, MockAPIServer, TestServer } from '@frontmcp/testing';

import { ECOMMERCE_OPENAPI_SPEC } from './helpers/ecommerce-openapi-spec';

describe('OpenAPI Adapter E2E', () => {
  let mockApi: MockAPIServer;
  let server: TestServer;
  let client: McpTestClient;

  beforeAll(async () => {
    // Create mock API server
    mockApi = new MockAPIServer({
      openApiSpec: ECOMMERCE_OPENAPI_SPEC,
      routes: [
        {
          method: 'GET',
          path: '/products',
          response: {
            body: [
              { id: 'prod-1', name: 'Widget', price: 9.99 },
              { id: 'prod-2', name: 'Gadget', price: 19.99 },
              { id: 'prod-3', name: 'Gizmo', price: 29.99 },
            ],
          },
        },
        {
          method: 'GET',
          path: '/products/missing',
          response: { status: 404, body: { error: 'Product not found' } },
        },
        {
          method: 'GET',
          path: '/products/:id',
          response: {
            body: { id: 'prod-1', name: 'Widget', price: 9.99, description: 'A useful widget' },
          },
        },
        {
          method: 'POST',
          path: '/auth/register',
          response: {
            status: 201,
            body: { id: 'user-1', email: 'test@example.com' },
          },
        },
      ],
      debug: false,
    });
    const apiInfo = await mockApi.start();

    // Start MCP server pointing to mock API
    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-openapi/src/main.ts',
      project: 'demo-e2e-openapi',
      env: {
        OPENAPI_BASE_URL: apiInfo.baseUrl,
        OPENAPI_SPEC_URL: apiInfo.specUrl,
      },
      startupTimeout: 30000,
      debug: false,
    });

    // Create a shared client for all tests
    client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      publicMode: true,
    }).buildAndConnect();
  }, 60000);

  afterAll(async () => {
    if (client) {
      await client.disconnect();
    }
    if (server) {
      await server.stop();
    }
    if (mockApi) {
      await mockApi.stop();
    }
  });

  describe('Tool Generation', () => {
    it('should generate tools from OpenAPI spec', async () => {
      const tools = await client.tools.list();

      // Should have generated tools from OpenAPI spec
      expect(tools).toBeDefined();
      expect(tools.length).toBeGreaterThan(0);

      // Verify tool names match operationIds from the spec
      const toolNames = tools.map((t) => t.name);
      expect(toolNames).toContain('listProducts');
      expect(toolNames).toContain('getProduct');
      expect(toolNames).toContain('registerUser');
    });
  });

  describe('Errors (#1704)', () => {
    it('answers an upstream 404 with _meta.code OPENAPI_UPSTREAM_ERROR and the status, and no errorCode', async () => {
      const result = await client.tools.call('getProduct', { id: 'missing' });

      expect(result).toBeError('OPENAPI_UPSTREAM_ERROR');
      expect(result.raw._meta).toMatchObject({ code: 'OPENAPI_UPSTREAM_ERROR', status: 404 });
      expect(result.raw._meta).not.toHaveProperty('errorCode');
      expect(JSON.parse(result.text() ?? '{}')).toMatchObject({ status: 404 });
    });

    it('answers an argument of the wrong shape with INVALID_INPUT, not TOOL_EXECUTION_ERROR', async () => {
      const result = await client.tools.call('listProductReviews', { id: { size: { nested: true } } });

      expect(result).toBeError('INVALID_INPUT');
      expect(result).toHaveTextContent("path parameter 'id' cannot be an object");
      expect(result.text()).not.toContain('nested');
    });

    it('never shows a value the server injected in a shape error', async () => {
      const result = await client.tools.call('getStoreSettings', {});

      expect(result).toBeError('INVALID_INPUT');
      expect(result).toHaveTextContent("header parameter 'tenant' cannot be an object");
      expect(JSON.stringify(result.raw)).not.toContain('e2e-injected-tenant-secret');
    });
  });

  describe('Resource Access', () => {
    it('should list custom resources', async () => {
      const resources = await client.resources.list();

      expect(resources).toBeDefined();
      expect(resources.length).toBeGreaterThan(0);

      // Verify the catalog resource exists
      const catalogResource = resources.find((r) => r.uri === 'ecommerce://catalog');
      expect(catalogResource).toBeDefined();
    });
  });

  describe('Prompt Access', () => {
    it('should list prompts', async () => {
      const prompts = await client.prompts.list();

      expect(prompts).toBeDefined();
      expect(prompts.length).toBeGreaterThan(0);

      // Verify the product-recommendation prompt exists
      const recommendationPrompt = prompts.find((p) => p.name === 'product-recommendation');
      expect(recommendationPrompt).toBeDefined();
    });
  });
});
