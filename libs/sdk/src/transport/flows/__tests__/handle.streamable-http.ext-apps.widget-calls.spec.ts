/**
 * Widget calls back to the server over a session (#681):
 *  - `ui/callServerTool` is the widget asking for data. The widget is already on screen, so the
 *    result carries the tool's data but not its rendered page (`_meta['ui/html']`), which a
 *    regular `tools/call` of the same tool still gets.
 *  - A `ui/*` method that returns nothing (`ui/log`) answers with `result: {}`: a JSON-RPC success
 *    response without `result` is not a valid response.
 *  - The call ends with the session, and when the client cancels it, as a `tools/call` does.
 *  - A tool the client is not offered answers as a name no tool has.
 *  - The MCP Apps names reach the same handlers as the earlier ones, and a widget's
 *    `notifications/message` is a notification: 202 with no body.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

import { z } from '@frontmcp/lazy-zod';

import { App, LogLevel, Tool, ToolContext } from '../../../common';
import { EXT_APPS_ERROR_CODES } from '../../../ext-apps';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';

@Tool({
  name: 'weather',
  inputSchema: { city: z.string() },
  ui: { template: (ctx: { output: unknown }) => `<p>${JSON.stringify(ctx.output)}</p>` },
})
class WeatherTool extends ToolContext {
  async execute(input: { city: string }) {
    return { city: input.city, temperature: 21 };
  }
}

/** Told of each `watch` call that starts, with the signal it got. */
let watchStarted: (signal: AbortSignal | undefined) => void = () => undefined;

@Tool({ name: 'watch', inputSchema: {} })
class WatchTool extends ToolContext {
  async execute() {
    const { signal } = this;
    const aborted = new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve()));
    watchStarted(signal);
    await Promise.race([aborted, new Promise((resolve) => setTimeout(resolve, 5_000).unref())]);
    return { aborted: signal?.aborted === true };
  }
}

@Tool({ name: 'for_agents', inputSchema: {}, availableWhen: { surface: ['agent'] } })
class ForAgentsTool extends ToolContext {
  async execute() {
    return { ran: true };
  }
}

@App({ id: 'forecast', name: 'Forecast', tools: [WeatherTool, WatchTool, ForAgentsTool] })
class ForecastApp {}

type JsonRpcAnswer = { jsonrpc: string; id: unknown; result?: Record<string, unknown>; error?: unknown };

describe('widget calls over a session', () => {
  let node: http.Server;
  let base: string;
  let sessionId: string;

  const post = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    fetch(`${base}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, ...body }),
    });

  /** The JSON-RPC message of a response, whether it came as JSON or as one SSE event. */
  async function answerOf(response: Response): Promise<JsonRpcAnswer> {
    const text = await response.text();
    const data = text.trimStart().startsWith('{')
      ? text
      : text
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .join('');
    return JSON.parse(data) as JsonRpcAnswer;
  }

  /** Open a session as a client does. */
  async function openSession(): Promise<string> {
    const initialized = await post({
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'host', version: '1.0.0' } },
    });
    const id = initialized.headers.get('mcp-session-id') ?? '';
    await initialized.text();
    expect(id).not.toBe('');
    await (await post({ method: 'notifications/initialized', id: undefined }, { 'mcp-session-id': id })).text();
    return id;
  }

  beforeAll(async () => {
    const app = (await FrontMcpInstance.createHandler({
      info: { name: 'widget-calls', version: '1.0.0' },
      logging: { level: LogLevel.Off },
      apps: [ForecastApp],
    })) as http.RequestListener;
    node = http.createServer(app);
    await new Promise<void>((resolve) => node.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(node.address() as AddressInfo).port}`;

    sessionId = await openSession();
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => node.close(() => resolve()));
  });

  it('a regular tools/call carries the rendered page', async () => {
    const answer = await answerOf(
      await post(
        { method: 'tools/call', params: { name: 'weather', arguments: { city: 'Oslo' } } },
        { 'mcp-session-id': sessionId },
      ),
    );

    const meta = answer.result?.['_meta'] as Record<string, unknown> | undefined;
    expect(typeof meta?.['ui/html']).toBe('string');
  });

  it('ui/callServerTool returns the data without the page', async () => {
    const answer = await answerOf(
      await post(
        { method: 'ui/callServerTool', params: { name: 'weather', arguments: { city: 'Oslo' } } },
        { 'mcp-session-id': sessionId },
      ),
    );

    expect(answer.error).toBeUndefined();
    const result = answer.result ?? {};
    expect(JSON.stringify(result)).toContain('"temperature":21');
    expect((result['_meta'] as Record<string, unknown> | undefined)?.['ui/html']).toBeUndefined();
  });

  it.each([
    [
      'the client cancels it',
      (session: Record<string, string>) =>
        post({ method: 'notifications/cancelled', id: undefined, params: { requestId: 41 } }, session),
    ],
    [
      'the client ends its session',
      (session: Record<string, string>) => fetch(`${base}/`, { method: 'DELETE', headers: session }),
    ],
  ])('the signal of a ui/callServerTool call aborts when %s', async (_label, end) => {
    const session = { 'mcp-session-id': await openSession() };
    const started = new Promise<AbortSignal | undefined>((resolve) => (watchStarted = resolve));
    const call = post({ method: 'ui/callServerTool', id: 41, params: { name: 'watch', arguments: {} } }, session);
    const signal = await started;

    await (await end(session)).text();

    expect(signal?.aborted).toBe(true);
    await (await call).text();
  });

  it('ui/callServerTool answers for a tool the client is not offered as for a name no tool has', async () => {
    const answerTo = async (name: string) => {
      const { error } = await answerOf(
        await post({ method: 'ui/callServerTool', params: { name, arguments: {} } }, { 'mcp-session-id': sessionId }),
      );
      const { code, message } = error as { code: number; message: string };
      // Outside production the message goes on to tell a developer why
      return { code, message: message.split('\n')[0].replace(name, '<name>') };
    };

    expect(await answerTo('for_agents')).toEqual(await answerTo('no_such_tool'));
  });

  it('a notifications/message from a widget is accepted with 202 and no body', async () => {
    const response = await post(
      { method: 'notifications/message', id: undefined, params: { level: 'info', data: 'widget says hi' } },
      { 'mcp-session-id': sessionId },
    );

    expect(response.status).toBe(202);
    expect(await response.text()).toBe('');
  });

  it.each(['ui/open-link', 'ui/request-display-mode', 'ui/update-model-context'])(
    '%s reaches its handler, which says this host does not support it',
    async (method) => {
      const answer = await answerOf(
        await post(
          { method, params: { url: 'https://example.com', mode: 'fullscreen', content: [] } },
          { 'mcp-session-id': sessionId },
        ),
      );

      expect(answer.error).toMatchObject({ code: EXT_APPS_ERROR_CODES.NOT_SUPPORTED });
    },
  );

  it('ui/log answers with an empty result', async () => {
    const answer = await answerOf(
      await post(
        { method: 'ui/log', params: { level: 'info', message: 'widget says hi' } },
        { 'mcp-session-id': sessionId },
      ),
    );

    expect(answer).toEqual({ jsonrpc: '2.0', id: 7, result: {} });
  });
});
