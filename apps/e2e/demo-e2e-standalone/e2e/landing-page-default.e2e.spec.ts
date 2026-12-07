/**
 * The landing page is on by default (BC2-006): a browser that opens the MCP URL gets the page, and an MCP client's
 * requests are answered as before. This server does not set `http.landingPage`.
 */
import { expect, test } from '@frontmcp/testing';

test.describe('Landing page default E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-standalone/src/main.ts',
    project: 'demo-e2e-standalone',
    publicMode: true,
  });

  test('serves the page to a browser opening the MCP URL', async ({ server }) => {
    const res = await fetch(`${server.info.baseUrl}/`, { headers: { accept: 'text/html,application/xhtml+xml' } });
    const page = await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type') ?? '').toContain('text/html');
    expect(page).toContain('Demo E2E Standalone');
    expect(page).toContain('claude mcp add');
  });

  test('still answers an MCP client', async ({ mcp }) => {
    expect((await mcp.tools.list()).length).toBeGreaterThan(0);
  });
});
