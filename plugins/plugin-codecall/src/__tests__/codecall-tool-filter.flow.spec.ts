/**
 * CodeCall names only the tools the SDK's `tools:filter` flow keeps for the caller: a tool a plugin takes out there is
 * absent from `codecall.search`, `codecall.describe`, a script's `getTool()` and its namespaces, and the review denies a
 * call of it.
 */
import 'reflect-metadata';

import { type CallToolResult } from '@frontmcp/protocol';
import { Client } from '@frontmcp/protocol/client';
import {
  App,
  createInMemoryServer,
  FlowHooksOf,
  FrontMcpInstance,
  LogLevel,
  Plugin,
  Tool,
  ToolContext,
  type FlowCtxOf,
} from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';
import { type CodeCallPluginOptionsInput } from '../codecall.types';

const FilterToolsHook = FlowHooksOf('tools:filter');

/** Takes out the tools tagged `draft`. */
@Plugin({ name: 'no-drafts' })
class NoDraftsPlugin {
  @FilterToolsHook.Did('filterTools')
  dropDrafts(ctx: FlowCtxOf<'tools:filter'>) {
    ctx.state.set(
      'tools',
      ctx.state.required.tools.filter((tool) => !tool.metadata.tags?.includes('draft')),
    );
  }
}

@Tool({ name: 'reports.read', description: 'Reads the quarterly report', inputSchema: {} })
class ReadReportTool extends ToolContext {
  async execute() {
    return { ran: 'reports.read' };
  }
}

@Tool({ name: 'reports.forecast', description: 'Forecasts the quarterly report', inputSchema: {}, tags: ['draft'] })
class ForecastReportTool extends ToolContext {
  async execute() {
    return { ran: 'reports.forecast' };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [ReadReportTool, ForecastReportTool] })
class DeskApp {}

function structured<T>(result: CallToolResult): T {
  if (result.structuredContent) return result.structuredContent as T;
  const [first] = result.content;
  if (first?.type !== 'text') throw new Error('the tool returned no text content');
  return JSON.parse(first.text) as T;
}

describe('CodeCall and the tools:filter flow', () => {
  const closing: Array<() => Promise<void>> = [];

  afterAll(async () => {
    for (const close of closing) await close();
  });

  /** Calls tools of a server with CodeCall under `options`. */
  async function callerOf(options: CodeCallPluginOptionsInput) {
    const instance = await FrontMcpInstance.createForGraph({
      info: { name: 'codecall-tool-filter', version: '1.0.0' },
      apps: [DeskApp],
      plugins: [CodeCallPlugin.init({ mode: 'codecall_only', ...options }), NoDraftsPlugin],
      logging: { level: LogLevel.Off },
    });
    const scope = instance.getScopes()[0] as Parameters<typeof createInMemoryServer>[0];
    const server = await createInMemoryServer(scope);
    const client = new Client({ name: 'spec', version: '1.0.0' });
    await client.connect(server.clientTransport);
    closing.push(async () => {
      await client.close();
      await server.close();
      await (scope as unknown as { dispose(): Promise<void> }).dispose();
    });
    return async <T>(name: string, args: Record<string, unknown>) =>
      structured<T>((await client.callTool({ name, arguments: args })) as CallToolResult);
  }

  describe('without review', () => {
    let call: Awaited<ReturnType<typeof callerOf>>;

    beforeAll(async () => {
      call = await callerOf({});
    });

    it('codecall.search leaves the tool out of its results and its total', async () => {
      const found = await call<{ tools: Array<{ name: string }>; totalAvailableTools: number }>('codecall.search', {
        queries: ['quarterly report'],
        minRelevanceScore: 0,
      });

      expect(found.tools.map((tool) => tool.name)).toEqual(['reports.read']);
      expect(found.totalAvailableTools).toBe(1);
    });

    it('codecall.describe reports it as not found', async () => {
      const toolNames = ['reports.read', 'reports.forecast'];
      const described = await call<{ tools: Array<{ name: string }>; notFound?: string[] }>('codecall.describe', {
        toolNames,
      });

      expect(described.tools.map((tool) => tool.name)).toEqual(['reports.read']);
      expect(described.notFound).toEqual(['reports.forecast']);
    });

    it('a script finds it neither with getTool() nor in its namespace', async () => {
      const script = "return { found: getTool('reports.forecast') !== undefined, methods: Object.keys(reports) };";
      const { result } = await call<{ result: unknown }>('codecall.execute', { script });

      expect(result).toEqual({ found: false, methods: ['read'] });
    });
  });

  it('the review denies a call of it as of a tool that is not available, and lets the others run', async () => {
    const call = await callerOf({ review: {} });
    const run = (name: string) =>
      call<{ status: string; result?: unknown }>('codecall.execute', {
        script: `return await callTool('${name}', {});`,
      });

    expect(await run('reports.read')).toMatchObject({ status: 'ok', result: { ran: 'reports.read' } });
    expect(await run('reports.forecast')).toMatchObject({
      status: 'denied',
      reason: 'Tool "reports.forecast" is not available to this script',
    });
  });
});
