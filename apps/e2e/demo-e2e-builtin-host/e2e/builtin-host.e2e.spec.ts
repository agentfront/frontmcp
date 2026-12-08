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

  test('reads the charset of a JSON body from its own parameter, not from a quoted value', async ({ server }) => {
    const post = (contentType: string) =>
      fetch(`${server.info.baseUrl}/form`, {
        method: 'POST',
        headers: { 'content-type': contentType },
        body: '{"a":1}',
      });

    const quoted = await post('application/json; profile="a; charset=iso-8859-1"; charset="utf-8"');
    const latin1 = await post('application/json; profile="x"; charset="iso-8859-1"');

    expect([quoted.status, await quoted.json()]).toEqual([200, { body: { a: 1 } }]);
    expect(latin1.status).toBe(415);
  });

  test('takes a legacy SSE message sent with a quoted UTF-8 charset', async ({ server }) => {
    const controller = new AbortController();
    const stream = await fetch(`${server.info.baseUrl}/sse`, {
      headers: { accept: 'text/event-stream' },
      signal: controller.signal,
    });
    try {
      const reader = stream.body!.getReader();
      let received = '';
      while (!/event: endpoint\ndata: (\S+)/.test(received)) {
        const { value, done } = await reader.read();
        if (done) break;
        received += new TextDecoder().decode(value);
      }
      const endpoint = /event: endpoint\ndata: (\S+)/.exec(received)?.[1] ?? '';
      const post = (contentType: string) =>
        fetch(new URL(endpoint, server.info.baseUrl), {
          method: 'POST',
          headers: { 'content-type': contentType },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        });

      const quoted = await post('application/json; charset="UTF-8"');
      const latin1 = await post('application/json; charset=latin1');

      expect(endpoint).toContain('sessionId=');
      expect(quoted.status).toBe(202);
      expect(latin1.status).toBe(415);
    } finally {
      controller.abort();
    }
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
