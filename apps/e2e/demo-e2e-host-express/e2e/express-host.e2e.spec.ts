// A server on @frontmcp/host-express: expressHost() on a running server, and the Express app of a serverless handler.
import * as http from 'node:http';

import express from 'express';

import { expressHost } from '@frontmcp/host-express';
import { FrontMcpInstance } from '@frontmcp/sdk';
import { expect, McpTestClient, test } from '@frontmcp/testing';

import { expressServerConfig } from '../src/express-server';

test.describe('expressHost() on a running server', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-host-express/src/main.ts',
    project: 'demo-e2e-host-express',
    publicMode: true,
  });

  test('serves MCP on the Express host', async ({ mcp }) => {
    const result = await mcp.tools.call('echo', { text: 'over Express' });

    expect(result).toBeSuccessful();
    expect(result.raw.structuredContent).toEqual({ echoed: 'over Express' });
  });

  test('runs an Express router, with its middleware and Express-only members, as a route', async ({ server }) => {
    const response = await fetch(`${server.info.baseUrl}/express/visit?from=e2e`);

    expect(response.status).toBe(200);
    expect(response.headers.get('x-express-middleware')).toBe('ran');
    expect(response.headers.get('set-cookie')).toContain('visited=yes');
    expect(await response.json()).toEqual({ ip: expect.any(String), query: { from: 'e2e' } });
  });
});

describe('an Express serverless app', () => {
  let listener: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    const handler = await FrontMcpInstance.createHandler({
      ...expressServerConfig,
      http: { ...expressServerConfig.http, hostFactory: expressHost() },
    });
    const ownApp = express();
    ownApp.use((_req, res, next) => {
      res.set('x-own-app', 'yes');
      next();
    });
    ownApp.use(handler as express.RequestHandler);
    listener = http.createServer(ownApp);
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(listener.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => listener.close(resolve));
  });

  it('is an Express app that serves MCP behind the middleware of the app it is mounted in', async () => {
    const client = await McpTestClient.create({ baseUrl }).withPublicMode().buildAndConnect();
    try {
      const result = await client.tools.call('echo', { text: 'serverless' });
      expect(result.raw.structuredContent).toEqual({ echoed: 'serverless' });
    } finally {
      await client.disconnect();
    }

    const visit = await fetch(`${baseUrl}/express/visit`);
    expect(visit.headers.get('x-own-app')).toBe('yes');
    expect(visit.headers.get('x-express-middleware')).toBe('ran');
  });
});
