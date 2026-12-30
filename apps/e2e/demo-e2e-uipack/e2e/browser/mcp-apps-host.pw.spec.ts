/**
 * Playwright: a widget in an MCP Apps host
 *
 * ChatGPT has `window.openai` next to the MCP Apps bridge. A widget uses the bridge, and `window.openai` only in an older
 * ChatGPT that leaves the handshake without an answer. A widget rendered for each call shows the page its call brings.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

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

/** Opens `html` in the frame of an MCP Apps host, which hands over `toolResult` and gives the frame each height it hears. */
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
        const view = document.getElementById('view');
        if (view && data.method === 'ui/notifications/size-changed') view.style.height = `${data.params.height}px`;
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

const heightsOf = async (page: Page) =>
  (await requestsOf(page, 'ui/notifications/size-changed')).map(({ params }) => Number(params['height']));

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

  const GROWING = () =>
    '<div id="list" style="height:600px"></div><button onclick="list.style.height=\'1000px\'">More</button>';

  function openCall(page: Page, sizing?: { autoResize: boolean }, template: () => unknown = GROWING) {
    const call = { toolName: 'seats', input: {}, output: {}, template, escapeStringResults: false, sizing };
    const toolResult = { _meta: renderToolTemplate(call).meta };
    return openInHost(page, renderCallPageShell({ toolName: 'seats', sizing }), { toolResult });
  }

  test('reports the height of the page its call brings, and again when that page grows', async ({ page }) => {
    const view = await openCall(page);
    await expect.poll(async () => Math.max(...(await heightsOf(page)))).toBeGreaterThan(600);

    await view.getByText('More').click();

    await expect.poll(async () => Math.max(...(await heightsOf(page)))).toBeGreaterThan(1000);
  });

  test('reports no height with autoResize: false, before its call and after', async ({ page }) => {
    const view = await openCall(page, { autoResize: false });
    await view.getByText('More').click();
    await expect(view.locator('#list')).toHaveCSS('height', '1000px');
    await page.waitForTimeout(500);

    expect(await heightsOf(page)).toEqual([]);
  });

  /** Answers the scripts a page loads from esm.sh with `scriptOf`, which gets their path. */
  const serveScripts = (page: Page, scriptOf: (file: string) => string | Buffer) =>
    page.route('https://esm.sh/**', (route) =>
      route.fulfill({
        body: scriptOf(new URL(route.request().url()).pathname),
        headers: { 'access-control-allow-origin': '*', 'content-type': 'text/javascript' },
      }),
    );

  test('reports the height of a Mermaid diagram once it is drawn', async ({ page }) => {
    const mermaid = path.resolve(__dirname, '../../../../../node_modules/mermaid');
    await serveScripts(page, (file) => fs.readFileSync(path.join(mermaid, file.replace(/^\/mermaid@\d+\//, ''))));
    const view = await openCall(page, undefined, () => 'graph TD\nA-->B\nB-->C\nC-->D\nD-->E\nE-->F');

    await expect(view.locator('pre.mermaid svg')).toBeVisible({ timeout: 30_000 });
    const drawn = await view.locator('pre.mermaid').evaluate((element) => element.getBoundingClientRect().height);

    expect(drawn).toBeGreaterThan(400);
    await expect.poll(async () => (await heightsOf(page)).at(-1)).toBeGreaterThanOrEqual(drawn);
  });

  test('keeps the size of a chart when the frame follows it', async ({ page }) => {
    // Chart.js makes a canvas as wide as its page and half as high, within its `max-height`
    await serveScripts(
      page,
      () => `export default class Chart {
      constructor({ canvas }) {
        const fit = () => {
          const width = document.body.clientWidth;
          canvas.style.width = width + 'px';
          canvas.style.height = Math.min(width / 2, parseFloat(getComputedStyle(canvas).maxHeight)) + 'px';
        };
        new ResizeObserver(fit).observe(document.body);
        window.addEventListener('resize', fit);
        fit();
      }
    }`,
    );
    const view = await openCall(page, undefined, () => ({ type: 'bar', data: { labels: ['A'], datasets: [] } }));
    await page.locator('#view').evaluate((frame) => (frame.style.width = '700px'));
    await expect.poll(async () => (await heightsOf(page)).at(-1)).toBeGreaterThan(300);
    await page.waitForTimeout(500);

    const height = await view.locator('#chart').evaluate((canvas) => canvas.getBoundingClientRect().height);
    expect(height).toBeGreaterThan(300);
    expect((await heightsOf(page)).length).toBeLessThan(5);
  });
});
