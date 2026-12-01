/**
 * E2E: web-standard routes (#1583). The same `fetch: (request) => Response` routes answer the same over the
 * node:http host of a running server and over `createFetchHandler()`, the handler Workers and edge runtimes use.
 */
import { FrontMcpInstance, LogLevel, type WebFetchHandler } from '@frontmcp/sdk';
import { expect, test } from '@frontmcp/testing';

import { ParentApp } from '../src/apps/parent';
import { webRoutes } from '../src/web-routes';

interface Exchange {
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}

const EXCHANGES: Exchange[] = [
  { path: '/web/status' },
  { path: '/web/files/42?v=1' },
  { method: 'POST', path: '/web/echo', headers: { 'content-type': 'application/octet-stream' }, body: 'bytes as sent' },
  {
    method: 'POST',
    path: '/web/size',
    headers: { 'content-type': 'application/octet-stream' },
    body: 'x'.repeat(1025),
  },
];

async function answerOf(response: Response) {
  const mediaType = (response.headers.get('content-type') ?? '').split(';')[0];
  const text = await response.text();
  return { status: response.status, mediaType, body: mediaType === 'application/json' ? JSON.parse(text) : text };
}

let fetchHandler: Promise<WebFetchHandler> | undefined;

function webFetchHandler(): Promise<WebFetchHandler> {
  fetchHandler ??= FrontMcpInstance.createFetchHandler({
    info: { name: 'Demo E2E Web Routes', version: '0.1.0' },
    apps: [ParentApp],
    logging: { level: LogLevel.Off },
    http: { bodyLimit: 1024, routes: webRoutes },
    auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  });
  return fetchHandler;
}

test.describe('Web-standard routes E2E (#1583)', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-standalone/src/main-web-routes.ts',
    project: 'demo-e2e-standalone',
  });

  test('answer the same over the node:http host and the fetch handler', async ({ server }) => {
    const handler = await webFetchHandler();
    for (const { path, ...init } of EXCHANGES) {
      const overNode = await answerOf(await fetch(`${server.info.baseUrl}${path}`, init));
      const overFetchHandler = await answerOf(await handler(new Request(`http://localhost${path}`, init)));

      expect({ path, ...overNode }).toEqual({ path, ...overFetchHandler });
    }
  });

  test('answer with what the route returned', async ({ server }) => {
    const files = await fetch(`${server.info.baseUrl}/web/files/42?v=1`);
    const tooLarge = await fetch(`${server.info.baseUrl}/web/size`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: 'x'.repeat(1025),
    });

    expect(await files.json()).toEqual({ id: '42', path: '/web/files/42', search: '?v=1' });
    expect(tooLarge.status).toBe(413);
  });

  test('are served by the node:http host without falling back to Express', async ({ server }) => {
    await fetch(`${server.info.baseUrl}/web/status`);

    expect(server.getLogs().join('\n')).not.toContain('Express serves every request');
  });
});
