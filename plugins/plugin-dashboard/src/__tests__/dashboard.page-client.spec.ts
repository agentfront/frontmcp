/**
 * The script of the dashboard page reads the graph with one `tools/call` of protocol 2026-07-28, which the Node server
 * and the fetch handler both serve, and shows an error as text.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

import { App, FrontMcpInstance, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '@frontmcp/sdk';

import { runDashboardPage } from '../__test-utils__/run-dashboard-page';
import { DashboardApp } from '../app/dashboard.app';
import { resetDashboardOptions } from '../dashboard.config-store';
import DashboardPlugin from '../dashboard.plugin';
import { dashboardPluginOptionsSchema } from '../dashboard.types';
import { generateDashboardHtml } from '../html/html.generator';

const TOKEN = 'dashboard-page-client-token';

@Tool({ name: 'charge', inputSchema: {} })
class ChargeTool extends ToolContext {
  async execute() {
    return {};
  }
}

@App({ id: 'billing', name: 'Billing', tools: [ChargeTool] })
class BillingApp {}

type Send = (path: string, init?: RequestInit) => Promise<Response>;

interface Host {
  send: Send;
  close(): Promise<void>;
}

const configWith = (config: Partial<FrontMcpConfigInput>): FrontMcpConfigInput =>
  ({
    info: { name: 'desk', version: '1.0.0' },
    apps: [BillingApp, DashboardApp],
    plugins: [DashboardPlugin.init({ enabled: true, auth: { enabled: true, token: TOKEN } })],
    auth: { mode: 'public' },
    logging: { level: LogLevel.Off, enableConsole: false },
    ...config,
  }) as FrontMcpConfigInput;

async function nodeHost(config: FrontMcpConfigInput): Promise<Host> {
  const server = http.createServer((await FrontMcpInstance.createHandler(config)) as http.RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    send: (path, init) => fetch(`http://127.0.0.1:${port}${path}`, init),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

async function fetchHandlerHost(config: FrontMcpConfigInput): Promise<Host> {
  const handler = await FrontMcpInstance.createFetchHandler(config);
  return {
    send: (path, init) => handler(new Request(`https://worker.example.com${path}`, init)),
    close: async () => undefined,
  };
}

/** Opens the page as a browser does: its script's requests carry the cookie the page set. */
async function openPage(send: Send, path = '/dashboard') {
  const page = await send(path, { headers: { authorization: `Bearer ${TOKEN}` } });
  const cookie = page.headers.get('set-cookie')?.split(';')[0] ?? '';
  const requests: Array<{ path: string; init?: RequestInit }> = [];
  const shown = await runDashboardPage(await page.text(), (url, init) => {
    requests.push({ path: String(url), init });
    return send(String(url), { ...init, headers: { ...(init?.headers as Record<string, string>), cookie } });
  });
  return { shown, requests };
}

afterEach(() => resetDashboardOptions());

describe('the script of the dashboard page', () => {
  it.each<[string, (config: FrontMcpConfigInput) => Promise<Host>, Partial<FrontMcpConfigInput>, string]>([
    ['the Node server', nodeHost, {}, '/dashboard'],
    [
      'a Node server whose clients get the older protocol by default',
      nodeHost,
      { transport: { protocol: 'legacy', defaultProtocolVersion: 'legacy' } } as never,
      '/dashboard',
    ],
    ['a Node server under an entry path', nodeHost, { http: { entryPath: '/mcp' } }, '/mcp/dashboard'],
    ['the fetch handler', fetchHandlerHost, {}, '/dashboard'],
  ])('shows the graph on %s, with one request', async (_host, start, config, endpoint) => {
    const host = await start(configWith(config));
    try {
      const { shown, requests } = await openPage(host.send);

      expect(shown.text).toContain('charge');
      expect(shown.text).toContain('Connected');
      expect(requests.map(({ path, init }) => [init?.method, path])).toEqual([['POST', endpoint]]);
      expect(JSON.stringify(requests)).not.toContain(TOKEN);
    } finally {
      await host.close();
    }
  });

  it('shows the graph again when the page is opened again', async () => {
    const host = await fetchHandlerHost(configWith({}));

    const first = await openPage(host.send);
    const second = await openPage(host.send);

    expect(second.shown).toEqual(first.shown);
  });

  const inlinePage = generateDashboardHtml(dashboardPluginOptionsSchema.parse({ enabled: true }));
  const MARKUP = '<img src=x onerror=alert(1)>';

  it.each([
    ['a JSON-RPC error', () => Response.json({ error: { code: -32001, message: MARKUP } }, { status: 401 }), MARKUP],
    [
      'an error result',
      () => Response.json({ result: { isError: true, content: [{ type: 'text', text: MARKUP }] } }),
      MARKUP,
    ],
    ['a page of a proxy', () => new Response('<h1>Bad gateway</h1>', { status: 502 }), 'HTTP 502'],
  ])('shows %s as text', async (_answer, answer, expected) => {
    const shown = await runDashboardPage(inlinePage, async () => answer());

    expect(shown.text).toContain('Connection Failed');
    expect(shown.text).toContain(expected);
    expect(new Set(shown.tags)).toEqual(new Set(['provider', 'div']));
  });

  it.each<[string, (signal: AbortSignal) => Promise<Response>]>([
    [
      'never answers',
      (signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
    ],
    [
      'stops in the middle of its answer',
      async (signal) =>
        new Response(
          new ReadableStream({
            start: (body) => signal.addEventListener('abort', () => body.error(signal.reason)),
          }),
        ),
    ],
  ])('gives up after ten seconds on a server that %s', async (_server, answer) => {
    const deadlines: number[] = [];
    const timeout = (milliseconds: number) => {
      deadlines.push(milliseconds);
      return AbortSignal.timeout(20);
    };

    const shown = await runDashboardPage(inlinePage, async (_url, init) => answer(init?.signal as AbortSignal), {
      timeout,
    });

    expect(deadlines).toEqual([10_000]);
    expect(shown.text).toContain('Connection Failed');
    expect(shown.text).toContain('timeout');
  });

  it('leaves the settings of a page from cdn.entrypoint as they are', () => {
    const page = generateDashboardHtml(
      dashboardPluginOptionsSchema.parse({ enabled: true, cdn: { entrypoint: 'https://cdn.example.com/ui.js' } }),
    );

    expect(page).toContain("mcpPath: '/dashboard'");
    expect(page).toContain("sseUrl: '/dashboard/sse'");
  });
});
