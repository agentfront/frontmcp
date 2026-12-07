// A server without a hostFactory serves on the built-in node:http host, also with Express installed (#1582).
import * as path from 'node:path';

import { expect, test } from '@frontmcp/testing';

const fixture = (file: string) => path.join('apps/e2e/demo-e2e-builtin-host/fixture', file);

test.describe('a server on the built-in host', () => {
  test.use({
    server: `node ${fixture('server.cjs')}`,
    project: 'demo-e2e-builtin-host',
    publicMode: true,
  });

  test('serves MCP', async ({ mcp }) => {
    const result = await mcp.tools.call('echo', { text: 'built-in' });

    expect(result).toBeSuccessful();
    expect(result.raw.structuredContent).toEqual({ echoed: 'built-in' });
  });

  test('serves its own routes with a flat query, and no Express member', async ({ server }) => {
    const values = await fetch(`${server.info.baseUrl}/values/42?filter[a]=1`);
    const expressMember = await fetch(`${server.info.baseUrl}/express-member`);

    expect(await values.json()).toEqual({ params: { id: '42' }, query: { 'filter[a]': '1' } });
    expect(expressMember.status).toBe(500);
  });

  test('parses a form body as flat fields, answers JSON in another charset 415, and serves a fetch route', async ({
    server,
  }) => {
    const form = await fetch(`${server.info.baseUrl}/form`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'a=1&b[c]=2',
    });
    const latin1 = await fetch(`${server.info.baseUrl}/form`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=latin1' },
      body: '{}',
    });
    const web = await fetch(`${server.info.baseUrl}/web/7`);

    expect(await form.json()).toEqual({ body: { a: '1', 'b[c]': '2' } });
    expect(latin1.status).toBe(415);
    expect(await web.json()).toEqual({ id: '7' });
  });

  test('warns once of the retired future.builtInHost, naming BC2-001', async ({ server }) => {
    const notices = server.getLogs().filter((line) => line.includes('future.builtInHost is no longer an option'));

    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('#bc2-001-the-built-in-host-serves-every-node-server');
  });

  test('answers a browser opening the MCP URL with the landing page, on by default (BC2-006)', async ({ server }) => {
    const browser = await fetch(`${server.info.baseUrl}/`, { headers: { accept: 'text/html,application/xhtml+xml' } });
    const page = await browser.text();

    expect(browser.status).toBe(200);
    expect(browser.headers.get('content-type')).toContain('text/html');
    expect(page).toContain('Demo E2E Built-in Host');
  });
});
