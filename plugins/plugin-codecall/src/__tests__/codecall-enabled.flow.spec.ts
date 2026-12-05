/**
 * CodeCall finds and describes the tools `tools/list` shows its caller: a tool whose `enabled` is off, by its own
 * switch or by the server's `enabled` map, is left out of `codecall.search`, reported in `notFound` by
 * `codecall.describe`, and not returned by a script's `getTool()`.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { type CallToolResult } from '@frontmcp/protocol';
import { Client } from '@frontmcp/protocol/client';
import {
  App,
  createInMemoryServer,
  FrontMcpInstance,
  LogLevel,
  Tool,
  ToolContext,
  type EnabledEntryRef,
  type EnabledSource,
} from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';

class Switch implements EnabledSource {
  on = false;
  get(): boolean {
    return this.on;
  }
  subscribe(): () => void {
    return () => undefined;
  }
}

const betaSwitch = new Switch();
const inCodeCall = { codecall: { enabledInCodeCall: true, visibleInListTools: false } };

@Tool({ name: 'users:list', description: 'Lists the users of the account', inputSchema: {}, ...inCodeCall })
class ListUsersTool extends ToolContext {
  async execute() {
    return { ran: 'users:list' };
  }
}

@Tool({
  name: 'reports:beta',
  description: 'Builds the beta usage report of the account',
  inputSchema: { quarter: z.number().optional() },
  enabled: betaSwitch,
  ...inCodeCall,
})
class BetaReportTool extends ToolContext {
  async execute(_input: { quarter?: number }) {
    return { ran: 'reports:beta' };
  }
}

@Tool({
  name: 'ledger:export',
  description: 'Exports the ledger of the account',
  inputSchema: { format: z.string().optional() },
  ...inCodeCall,
})
class ExportLedgerTool extends ToolContext {
  async execute(_input: { format?: string }) {
    return { ran: 'ledger:export' };
  }
}

@App({
  id: 'ops',
  name: 'Ops',
  tools: [ListUsersTool, BetaReportTool, ExportLedgerTool],
  plugins: [CodeCallPlugin.init({ mode: 'codecall_only' })],
})
class OpsApp {}

function structured<T>(result: CallToolResult): T {
  if (result.structuredContent) return result.structuredContent as T;
  const [first] = result.content;
  if (first?.type !== 'text') throw new Error('the tool returned no text content');
  return JSON.parse(first.text) as T;
}

describe('CodeCall and enabled', () => {
  let client: Client;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const instance = await FrontMcpInstance.createForGraph({
      info: { name: 'codecall-enabled', version: '1.0.0' },
      apps: [OpsApp],
      logging: { level: LogLevel.Off },
      enabled: (entry: EnabledEntryRef) => (entry.name.startsWith('ledger:') ? false : undefined),
    });
    const scope = instance.getScopes()[0] as Parameters<typeof createInMemoryServer>[0];
    const server = await createInMemoryServer(scope);
    client = new Client({ name: 'spec', version: '1.0.0' });
    await client.connect(server.clientTransport);
    close = async () => {
      await client.close();
      await server.close();
      await (scope as unknown as { dispose(): Promise<void> }).dispose();
    };
  });

  afterAll(async () => {
    await close();
  });

  afterEach(() => {
    betaSwitch.on = false;
  });

  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;
  const searchNames = async (...queries: string[]) =>
    structured<{ tools: Array<{ name: string }> }>(
      await call('codecall.search', { queries, minRelevanceScore: 0 }),
    ).tools.map((tool) => tool.name);
  const describeTools = async (...toolNames: string[]) =>
    structured<{ tools: Array<{ name: string }>; notFound?: string[] }>(await call('codecall.describe', { toolNames }));

  it('searches only the tools that are on', async () => {
    const found = await searchNames('list users', 'beta usage report', 'export ledger');

    expect(found).toContain('users:list');
    expect(found).not.toContain('reports:beta');
    expect(found).not.toContain('ledger:export');
  });

  it('describes a tool that is off as one it does not know', async () => {
    const described = await describeTools('users:list', 'reports:beta', 'ledger:export');

    expect(described.tools.map((tool) => tool.name)).toEqual(['users:list']);
    expect(described.notFound).toEqual(expect.arrayContaining(['reports:beta', 'ledger:export']));
  });

  it('describes a tool once its switch is on', async () => {
    betaSwitch.on = true;

    const described = await describeTools('reports:beta');

    expect(described.tools.map((tool) => tool.name)).toEqual(['reports:beta']);
  });

  it("gives a script's getTool() no tool that is off", async () => {
    const run = structured<{ status: string; result?: unknown }>(
      await call('codecall.execute', {
        script: `return [getTool('users:list') !== undefined, getTool('reports:beta'), getTool('ledger:export')];`,
      }),
    );

    expect(run).toMatchObject({ status: 'ok', result: [true, undefined, undefined] });
  });
});
