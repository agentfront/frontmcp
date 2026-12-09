/**
 * Playwright: the bridge script `@frontmcp/ui/bridge` generates hears only its host, in a real browser.
 *
 * A host page frames an MCP Apps widget, and the widget frames a page of its own. That inner page posts a
 * `tool-input` notification to the widget before the host does. The widget's bridge drops it and takes the host's.
 * All three pages share one origin, so only the sender's window tells them apart.
 */
import * as http from 'http';

import { expect, test } from '@playwright/test';

import { generateBridgeIIFE } from '@frontmcp/ui/bridge';

let server: http.Server | undefined;

function page(body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"></head><body>${body}</body></html>`;
}

const toolInput = (city: string) =>
  JSON.stringify({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: { city } } });

const PAGES: Record<string, string> = {
  '/host': page(`<iframe id="widget" src="/widget"></iframe>
<script>
  window.addEventListener('message', function (event) {
    // Answer the widget's handshake so it settles, then send the real tool input once the inner frame has spoken
    if (event.data && event.data.method === 'ui/initialize') {
      event.source.postMessage({ jsonrpc: '2.0', id: event.data.id, result: { hostCapabilities: {} } }, '*');
    }
    if (event.data === 'inner-sent') {
      document.getElementById('widget').contentWindow.postMessage(${toolInput('Paris')}, '*');
    }
  });
</script>`),
  '/widget': page(`<script>
  window.__mcpPlatform = 'ext-apps';
  window.__inputs = [];
  window.addEventListener('tool:input', function (event) { window.__inputs.push(event.detail.arguments); });
</script>
<script>${generateBridgeIIFE({ adapters: ['ext-apps', 'generic'] })}</script>
<iframe id="inner" src="/inner"></iframe>`),
  '/inner': page(`<script>
  window.parent.postMessage(${toolInput('Nowhere')}, '*');
  setTimeout(function () { window.parent.parent.postMessage('inner-sent', '*'); }, 100);
</script>`),
};

test.beforeAll(async () => {
  server = http.createServer((req, res) => {
    const html = PAGES[req.url ?? ''];
    res.writeHead(html ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html ?? 'not found');
  });
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
});

test.afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
});

test('the ui bridge takes tool input from its host and drops what a frame inside the widget sends', async ({
  page: browser,
}) => {
  const address = server?.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await browser.goto(`http://127.0.0.1:${port}/host`);

  const widget = browser.frame({ url: /\/widget$/ });
  expect(widget).toBeTruthy();
  await expect
    .poll(
      () => widget?.evaluate(() => JSON.stringify((window as unknown as { __inputs?: unknown[] }).__inputs ?? null)),
      { timeout: 10_000 },
    )
    .toBe(JSON.stringify([{ city: 'Paris' }]));
});
