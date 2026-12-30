/**
 * Playwright: what a widget says to the chat and to the model
 *
 * A simulated MCP Apps host refuses a message in any other format than the one of the specification, and a simulated
 * ChatGPT records the calls of `window.openai`.
 */
import { expect, test } from '@playwright/test';

import { buildShell } from '@frontmcp/uipack';

import { serveHtml, stopServer } from './helpers';

const WIDGET = `<button id="say">Say it</button><button id="tell">Tell the model</button><output id="result"></output>
<script>
  var result = document.getElementById('result');
  function show(promise) {
    promise.then(function () { result.textContent = 'sent'; }, function (error) { result.textContent = error.message; });
  }
  document.getElementById('say').onclick = function () { show(window.FrontMcpBridge.sendMessage('I hold A1')); };
  document.getElementById('tell').onclick = function () { show(window.FrontMcpBridge.updateModelContext({ seat: 'A1' })); };
</script>`;

const HOST_SCRIPT = `<script>
  window.requests = [];
  window.addEventListener('message', function (event) {
    var message = event.data;
    if (!message || message.jsonrpc !== '2.0' || message.id === undefined || !message.method) return;
    var answer = { jsonrpc: '2.0', id: message.id, result: {} };
    if (message.method === 'ui/initialize') {
      answer.result = { protocolVersion: '2026-01-26', hostInfo: { name: 'test-host', version: '1.0.0' },
        hostCapabilities: { message: { text: {} }, updateModelContext: { text: {} } }, hostContext: {} };
    } else {
      window.requests.push({ method: message.method, params: message.params });
      var isMessage = message.params.role === 'user' && Array.isArray(message.params.content);
      if (message.method === 'ui/message' && !isMessage) {
        delete answer.result;
        answer.error = { code: -32602, message: 'Invalid params' };
      }
    }
    event.source.postMessage(answer, '*');
  });
</script>`;

test.describe('What a widget says', () => {
  test.afterEach(() => stopServer());

  test('reaches the chat and the model of an MCP Apps host', async ({ page }) => {
    const { html } = buildShell(WIDGET, { toolName: 'seats' });
    const frame = `<iframe id="view" srcdoc="${html.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></iframe>`;
    const url = await serveHtml(`<!DOCTYPE html><html><body>${HOST_SCRIPT}${frame}</body></html>`);
    await page.goto(url);
    const view = page.frameLocator('#view');
    await view.locator('html').evaluate(() => {
      const bridge = (window as unknown as { FrontMcpBridge: { initialized: boolean } }).FrontMcpBridge;
      return bridge.initialized || new Promise((ready) => window.addEventListener('bridge:ready', ready));
    });

    await view.locator('#say').click();
    await expect(view.locator('#result')).toHaveText('sent');
    await view.locator('#tell').click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { requests: unknown[] }).requests))
      .toEqual([
        { method: 'ui/message', params: { role: 'user', content: [{ type: 'text', text: 'I hold A1' }] } },
        {
          method: 'ui/update-model-context',
          params: { content: [{ type: 'text', text: '{"seat":"A1"}' }], structuredContent: { seat: 'A1' } },
        },
      ]);
  });

  test('reaches the chat and the model in ChatGPT', async ({ page }) => {
    await page.addInitScript(() => {
      const calls: unknown[] = [];
      Object.assign(window, {
        calls,
        openai: {
          callTool: async () => ({}),
          sendFollowUpMessage: async (message: unknown) => void calls.push(['sendFollowUpMessage', message]),
          setWidgetState: (state: unknown) => void calls.push(['setWidgetState', state]),
        },
      });
    });
    const url = await serveHtml(buildShell(WIDGET, { toolName: 'seats' }).html);
    await page.goto(url);
    await page.locator('#say').click();
    await expect(page.locator('#result')).toHaveText('sent');
    await page.locator('#tell').click();

    await expect
      .poll(() => page.evaluate(() => (window as unknown as { calls: unknown[] }).calls))
      .toEqual([
        ['sendFollowUpMessage', { prompt: 'I hold A1' }],
        ['setWidgetState', { modelContent: { seat: 'A1' } }],
      ]);
  });
});
