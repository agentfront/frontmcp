/**
 * What CodeCall offers goes to the model, so a tool for its MCP Apps page only (`_meta.ui.visibility: ['app']`) is left
 * out, except one that sets `enabledInCodeCall: true`, which the server names in a warning.
 */
import 'reflect-metadata';

import { type CallToolResult } from '@frontmcp/protocol';
import {
  App,
  connect,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  type DirectClient,
  type LogRecord,
} from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';

const ran: string[] = [];
const warnings: string[] = [];

@Tool({ name: 'orders:list', description: 'Lists the orders of the account', inputSchema: {} })
class ListOrdersTool extends ToolContext {
  async execute() {
    return { orders: 1 };
  }
}

@Tool({
  name: 'orders:confirm',
  description: 'Confirms the orders of the account',
  inputSchema: {},
  _meta: { ui: { visibility: ['app'] } },
})
class ConfirmOrdersTool extends ToolContext {
  async execute() {
    ran.push('orders:confirm');
    return { confirmed: true };
  }
}

@Tool({
  name: 'orders:refresh',
  description: 'Refreshes the orders of the account',
  inputSchema: {},
  codecall: { enabledInCodeCall: true },
  _meta: { ui: { visibility: ['app'] } },
} as never)
class RefreshOrdersTool extends ToolContext {
  async execute(_input: Record<string, unknown>) {
    ran.push('orders:refresh');
    return { refreshed: true };
  }
}

@LogTransport({ name: 'PageToolWarnings', description: 'Keeps the warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn) warnings.push(record.message);
  }
}

@App({
  id: 'shop',
  name: 'Shop',
  tools: [ListOrdersTool, ConfirmOrdersTool, RefreshOrdersTool],
  plugins: [CodeCallPlugin.init({ mode: 'codecall_only' })],
})
class ShopApp {}

describe('CodeCall and tools for the app page only', () => {
  let client: DirectClient;

  beforeAll(async () => {
    client = await connect({
      info: { name: 'codecall-page-tools', version: '1.0.0' },
      apps: [ShopApp],
      logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
    });
  });

  afterAll(() => client.close());

  beforeEach(() => {
    ran.length = 0;
  });

  async function call(name: string, args: Record<string, unknown>) {
    const result = (await client.callTool(name, args)) as CallToolResult;
    return { isError: result.isError === true, content: (result.structuredContent ?? {}) as Record<string, unknown> };
  }

  it('leaves one out of search and describe', async () => {
    const { content: found } = await call('codecall:search', { queries: ['orders of the account'] });
    const names = (found['tools'] as Array<{ name: string }>).map(({ name }) => name).sort();
    const { content: described } = await call('codecall:describe', { toolNames: ['orders:confirm', 'orders:list'] });

    expect(names).toEqual(['orders:list', 'orders:refresh']);
    expect(described['notFound']).toEqual(['orders:confirm']);
  });

  it('does not run one for a script or for codecall:invoke', async () => {
    const { content: script } = await call('codecall:execute', {
      script: `return { known: getTool('orders:confirm') !== undefined, answer: await callTool('orders:confirm', {}) };`,
    });
    const invoked = await call('codecall:invoke', { tool: 'orders:confirm', input: {} });

    expect(script['status']).not.toBe('ok');
    expect(invoked.isError).toBe(true);
    expect(ran).toEqual([]);
  });

  it('keeps one with enabledInCodeCall: true, and says so once', async () => {
    const { content: script } = await call('codecall:execute', {
      script: `return await callTool('orders:refresh', {});`,
    });

    expect(script).toMatchObject({ status: 'ok', result: { refreshed: true } });
    expect(ran).toEqual(['orders:refresh']);
    const named = warnings.filter((message) => message.includes('orders:refresh'));
    expect(named).toEqual([expect.stringContaining('codecall.enabledInCodeCall: true')]);
  });
});
