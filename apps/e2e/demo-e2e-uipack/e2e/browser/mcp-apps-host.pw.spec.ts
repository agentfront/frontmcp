/**
 * Playwright: a widget in an MCP Apps host
 *
 * ChatGPT has `window.openai` next to the MCP Apps bridge. A widget uses the bridge, and `window.openai` only in an older
 * ChatGPT that leaves the handshake without an answer. A widget rendered for each call shows the page its call brings.
 */
import { expect, test, type Page } from '@playwright/test';

import { buildShell } from '@frontmcp/uipack';
import { renderCallPageShell, renderToolTemplate } from '@frontmcp/uipack/adapters';

import { serveHtml, stopServer } from './helpers';

const WIDGET = `<button id="say">Say it</button><button id="hold">Hold</button><button data-tool-call="hold">Hold too</button>
<script>
  document.getElementById('say').onclick = function () { window.FrontMcpBridge.sendMessage('I hold A1'); };
  document.getElementById('hold').onclick = function () { window.FrontMcpBridge.callTool('hold', { seat: 'A1' }); };
</script>`;

const OPENAI_SCRIPT = `<script>
  window.legacyCalls = [];
  function record(name) { return function (value) { window.legacyCalls.push([name, value]); return Promise.resolve({}); }; }
  window.openai = { callTool: record('callTool'), sendFollowUpMessage: record('sendFollowUpMessage'),
    notifyIntrinsicHeight: record('notifyIntrinsicHeight') };
</script>`;

interface HostWindow {
  requests: { method: string; params: Record<string, unknown> }[];
  answers: boolean;
  toolResult?: Record<string, unknown>;
}

/** Opens `html` in the frame of an MCP Apps host, which hands over `toolResult` once the widget is ready. */
async function openInHost(page: Page, html: string, { answers = true, toolResult = {} } = {}) {
  await page.addInitScript(
    (host) => {
      if (window.parent !== window) return;
      const own = Object.assign(window as unknown as HostWindow, { requests: [], ...host });
      window.addEventListener('message', ({ data, source }) => {
        if (data?.jsonrpc !== '2.0' || !data.method) return;
        own.requests.push({ method: data.method, params: data.params });
        const send = (message: object) => (source as Window).postMessage({ jsonrpc: '2.0', ...message }, '*');
        if (!own.answers) return;
        if (data.method === 'ui/notifications/initialized') {
          send({ method: 'ui/notifications/tool-result', params: own.toolResult });
        }
        if (data.id === undefined) return;
        const handshake = {
          protocolVersion: '2026-01-26',
          hostInfo: { name: 'test-host', version: '1.0.0' },
          hostCapabilities: { serverTools: {}, message: { text: {} } },
          hostContext: {},
        };
        send({ id: data.id, result: data.method === 'ui/initialize' ? handshake : {} });
      });
    },
    { answers, toolResult },
  );
  const frame = `<iframe id="view" srcdoc="${html.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></iframe>`;
  await page.goto(await serveHtml(`<!DOCTYPE html><html><body>${frame}</body></html>`));
  return page.frameLocator('#view');
}

const requestsOf = (page: Page, method: string) =>
  page.evaluate(
    (wanted) => (window as unknown as HostWindow).requests.filter((request) => request.method === wanted),
    method,
  );

function widgetPage(): string {
  const { html } = buildShell(WIDGET, { toolName: 'seats' });
  return html.replace('<head>', `<head>${OPENAI_SCRIPT}`);
}

test.describe('A widget in an MCP Apps host', () => {
  test.afterEach(() => stopServer());

  test('uses the MCP Apps bridge of ChatGPT, and not window.openai', async ({ page }) => {
    const view = await openInHost(page, widgetPage());
    await expect.poll(() => requestsOf(page, 'ui/notifications/initialized')).toHaveLength(1);

    await view.locator('#say').click();
    await view.locator('#hold').click();
    await view.locator('[data-tool-call]').click();

    await expect.poll(() => requestsOf(page, 'ui/message')).toHaveLength(1);
    await expect.poll(() => requestsOf(page, 'tools/call')).toHaveLength(2);
    expect((await requestsOf(page, 'ui/initialize'))[0].params['protocolVersion']).toBe('2026-01-26');
    expect(await view.locator('html').evaluate(() => (window as unknown as { legacyCalls: [] }).legacyCalls)).toEqual(
      [],
    );
  });

  test('reports its height without any sizing option', async ({ page }) => {
    await openInHost(page, buildShell(WIDGET, { toolName: 'seats' }).html);

    await expect
      .poll(async () => (await requestsOf(page, 'ui/notifications/size-changed'))[0]?.params['height'])
      .toBeGreaterThan(0);
  });

  test('uses window.openai in an older ChatGPT that does not answer the bridge', async ({ page }) => {
    const view = await openInHost(page, widgetPage(), { answers: false });
    const legacyCalls = () =>
      view.locator('html').evaluate(() => (window as unknown as { legacyCalls: unknown[] }).legacyCalls);
    await expect.poll(async () => (await legacyCalls())[0]).toEqual(['notifyIntrinsicHeight', expect.any(Number)]);

    await view.locator('#say').click();
    await view.locator('#hold').click();

    await expect.poll(legacyCalls).toContainEqual(['sendFollowUpMessage', { prompt: 'I hold A1' }]);
    await expect.poll(legacyCalls).toContainEqual(['callTool', 'hold']);
  });

  test('shows the page its call brings, over the same connection', async ({ page }) => {
    const template = ({ output }: { output: { free: number } }) =>
      `<p id="free">${output.free} seats are free</p>${WIDGET}`;
    const { meta } = renderToolTemplate({
      toolName: 'seats',
      input: {},
      output: { free: 2 },
      template,
      escapeStringResults: false,
    });
    const view = await openInHost(page, renderCallPageShell({ toolName: 'seats' }), { toolResult: { _meta: meta } });
    await expect(view.locator('#free')).toHaveText('2 seats are free');

    await view.locator('#hold').click();

    await expect.poll(() => requestsOf(page, 'tools/call')).toHaveLength(1);
    expect(await requestsOf(page, 'ui/initialize')).toHaveLength(1);
    expect(await requestsOf(page, 'ui/notifications/initialized')).toHaveLength(1);
  });
});
