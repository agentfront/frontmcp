/**
 * Playwright: a widget in an MCP Apps host
 *
 * ChatGPT has `window.openai` next to the MCP Apps bridge. A widget uses the bridge, and `window.openai` only in an older
 * ChatGPT that leaves the handshake without an answer. A widget rendered for each call shows the page its call brings.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { expect, test, type Page } from '@playwright/test';
import { build } from 'esbuild';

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
  /** What the host answers to the handshake, when not that it offers tool calls and messages. */
  handshake?: { result?: object; error?: object };
  /** After how many milliseconds the host answers the handshake. */
  handshakeDelay?: number;
  /** What the frame answers to the requests of the host. */
  replies?: { id: string; result?: object; error?: { code: number } }[];
}

/** Opens `html` in the frame of an MCP Apps host, which hands over `toolResult` and gives the frame each height it hears. */
async function openInHost(
  page: Page,
  html: string,
  { answers = true, toolResult = {}, handshake, handshakeDelay = 0 }: Partial<HostWindow> = {},
) {
  await page.addInitScript(
    (host) => {
      if (window.parent !== window) return;
      const own = Object.assign(window as unknown as HostWindow, { requests: [], replies: [], ...host });
      window.addEventListener('message', ({ data, source }) => {
        if (data?.jsonrpc === '2.0' && !data.method) own.replies?.push(data);
        if (data?.jsonrpc !== '2.0' || !data.method) return;
        own.requests.push({ method: data.method, params: data.params });
        const send = (message: object) => (source as Window).postMessage({ jsonrpc: '2.0', ...message }, '*');
        if (!own.answers) return;
        const view = document.getElementById('view');
        if (view && data.method === 'ui/notifications/size-changed') view.style.height = `${data.params.height}px`;
        if (data.method === 'ui/notifications/initialized') {
          send({ method: 'ui/notifications/tool-result', params: own.toolResult });
          send({ id: 'known', method: 'ping' });
          send({ id: 'unknown', method: 'ui/unknown' });
        }
        if (data.id === undefined) return;
        const accepted = {
          protocolVersion: '2026-01-26',
          hostInfo: { name: 'test-host', version: '1.0.0' },
          hostCapabilities: { serverTools: {}, message: { text: {} } },
          hostContext: {},
        };
        if (data.method !== 'ui/initialize') return send({ id: data.id, result: {} });
        setTimeout(() => send({ id: data.id, ...(own.handshake ?? { result: accepted }) }), own.handshakeDelay);
      });
    },
    { answers, toolResult, handshake, handshakeDelay },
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

  test('goes from window.openai to the bridge when the host answers later', async ({ page }) => {
    const toolResult = { structuredContent: { free: 2 } };
    const view = await openInHost(page, widgetPage(), { toolResult, handshakeDelay: 1500 });
    await expect.poll(() => requestsOf(page, 'ui/notifications/initialized')).toHaveLength(1);

    await view.locator('#hold').click();

    await expect.poll(() => requestsOf(page, 'tools/call')).toHaveLength(1);
    const output = () =>
      view
        .locator('html')
        .evaluate(() =>
          (window as unknown as { FrontMcpBridge: { getToolOutput(): unknown } }).FrontMcpBridge.getToolOutput(),
        );
    await expect.poll(output).toEqual({ free: 2 });
  });

  /** A page whose own code uses the bridge class of `@frontmcp/ui`, as a bundled widget does. */
  async function pageWithBridgeClass(): Promise<string> {
    const contents = `import { ExtAppsAdapter } from '@frontmcp/ui/bridge';
      const adapter = new ExtAppsAdapter();
      adapter.onToolResult((content) => { document.getElementById('free').textContent = content[0].text; });
      adapter.initialize();`;
    const stdin = { contents, resolveDir: __dirname };
    const { outputFiles } = await build({ stdin, bundle: true, write: false, format: 'iife', platform: 'browser' });
    return `<!DOCTYPE html><html><body><p id="free"></p><script>${outputFiles[0].text.replaceAll('</script', '<\\/script')}</script></body></html>`;
  }

  for (const [bridge, htmlOf] of [
    ['script', async () => buildShell(WIDGET, { toolName: 'seats' }).html],
    ['class', pageWithBridgeClass],
  ] as const) {
    test(`answers the requests of the host, and says once that it is ready, with the bridge ${bridge}`, async ({
      page,
    }) => {
      const toolResult = { content: [{ type: 'text', text: '2 seats' }] };
      const view = await openInHost(page, await htmlOf(), { toolResult });
      const replies = () => page.evaluate(() => (window as unknown as HostWindow).replies);

      await expect.poll(replies).toEqual([
        { jsonrpc: '2.0', id: 'known', result: {} },
        { jsonrpc: '2.0', id: 'unknown', error: { code: -32601, message: 'Method not found' } },
      ]);
      expect(await requestsOf(page, 'ui/notifications/initialized')).toHaveLength(1);
      if (bridge === 'class') await expect(view.locator('#free')).toHaveText('2 seats');
    });
  }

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

  for (const [answer, handshake, called] of [
    ['answers without offering tool calls', { result: { hostCapabilities: {}, hostContext: {} } }, ['hold', 'hold']],
    ['refuses the handshake', { error: { code: -32000, message: 'Not allowed' } }, []],
  ] as const) {
    test(`calls ${called.length} tools through window.openai when the host ${answer}`, async ({ page }) => {
      const view = await openInHost(page, widgetPage(), { handshake });
      const frame = view.locator('html');
      await expect
        .poll(() =>
          frame.evaluate(
            () => (window as unknown as { FrontMcpBridge: { initialized: boolean } }).FrontMcpBridge.initialized,
          ),
        )
        .toBe(true);

      await view.locator('#hold').click();
      await view.locator('[data-tool-call]').click();
      await page.waitForTimeout(300);

      const legacyCalls = await frame.evaluate(
        () => (window as unknown as { legacyCalls: [string, string][] }).legacyCalls,
      );
      expect(legacyCalls.filter(([name]) => name === 'callTool').map(([, tool]) => tool)).toEqual(called);
      expect(await requestsOf(page, 'tools/call')).toEqual([]);
    });
  }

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

  interface ChatGptWindow {
    openai?: object;
    heights: number[];
    calls: string[];
    loads?: number;
  }

  /** Opens `html` in a ChatGPT, which sets `atOnce` before the page loads and `later` 300 ms after; an older one by default. */
  async function openInChatGpt(page: Page, html: string, atOnce: object, later: object, host = { answers: false }) {
    await page.addInitScript(
      ([now, soon]) => {
        const own = window as unknown as ChatGptWindow;
        if (window.parent === window || own.openai) return;
        own.heights = [];
        own.calls = [];
        const notifyIntrinsicHeight = (height: number) => own.heights.push(height);
        const callTool = (name: string) => Promise.resolve({ calls: own.calls.push(name) });
        const openai = { callTool, notifyIntrinsicHeight, ...now };
        own.openai = openai;
        setTimeout(() => {
          Object.assign(openai, soon);
          window.dispatchEvent(new CustomEvent('openai:set_globals', { detail: { globals: soon } }));
        }, 300);
      },
      [atOnce, later],
    );
    return openInHost(page, html, host);
  }

  const RESULT = { toolOutput: { free: 2 } };

  for (const [time, atOnce, later] of [
    ['before the page loads', RESULT, {}],
    ['while the bridge waits', {}, RESULT],
  ] as const) {
    test(`gets a result that an older ChatGPT sets ${time}`, async ({ page }) => {
      const script = `FrontMcpBridge.onToolResult(function (output) { free.textContent = output.free; });`;
      const { html } = buildShell(`<p id="free"></p><script>${script}</script>`, { toolName: 'seats' });

      const view = await openInChatGpt(page, html, atOnce, later);

      await expect(view.locator('#free')).toHaveText('2');
    });

    test(`shows only the page of a call that an older ChatGPT brings ${time}, and its height`, async ({ page }) => {
      const template = () => '<div id="root"><p style="height:600px">The page of the call</p></div>';
      const call = { toolName: 'seats', input: {}, output: { free: 2 }, template, escapeStringResults: false };
      const brought = { ...RESULT, toolResponseMetadata: renderToolTemplate(call).meta };
      const [first, second] = [atOnce, later].map((globals) => (globals === RESULT ? brought : {}));

      const view = await openInChatGpt(page, renderCallPageShell({ toolName: 'seats' }), first, second);

      const heights = () =>
        view.locator('html').evaluate(() => (window as unknown as { heights: number[] }).heights.at(-1));
      await expect.poll(heights).toBeGreaterThan(600);
      await page.waitForTimeout(1500);
      expect((await view.locator('body').innerText()).trim()).toBe('The page of the call');
    });

    for (const answers of [false, true]) {
      test(`loads the page of a call once, and one click calls once, with the page ${time} in ${answers ? 'a new' : 'an older'} ChatGPT`, async ({
        page,
      }) => {
        const template = () =>
          '<script>window.loads = (window.loads || 0) + 1;</script><button data-tool-call="hold">Hold</button>';
        const call = { toolName: 'seats', input: {}, output: { free: 2 }, template, escapeStringResults: false };
        const { meta } = renderToolTemplate(call);
        const brought = { ...RESULT, toolResponseMetadata: meta };
        const [first, second] = [atOnce, later].map((globals) => (globals === RESULT ? brought : {}));
        const host = { answers, toolResult: { _meta: meta } };

        const view = await openInChatGpt(page, renderCallPageShell({ toolName: 'seats' }), first, second, host);
        await page.waitForTimeout(1500);
        await view.locator('[data-tool-call]').click();
        await page.waitForTimeout(300);

        const seen = await view.locator('html').evaluate(() => {
          const { loads, calls } = window as unknown as ChatGptWindow;
          return { loads, calls };
        });
        expect(seen).toEqual({ loads: 1, calls: answers ? [] : ['hold'] });
        expect(await requestsOf(page, 'tools/call')).toHaveLength(answers ? 1 : 0);
      });
    }
  }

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
