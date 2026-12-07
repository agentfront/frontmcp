/**
 * An app's plugin hooks see only that app's entries (2.0, BC2-042). A list hook of a plugin installed on an app runs
 * on that app's slice of `tools/list` (and the other list flows); its changes go back in the slice's places, so the
 * list keeps its order. `appliesTo: 'all-apps'` and server-level hooks see the whole list, and `'uncovered-apps'`
 * hooks see the apps no instance of them covers. A `tools/call` for a name no app has runs no app's hooks.
 */
import 'reflect-metadata';

import {
  App,
  DynamicPlugin,
  FlowHooksOf,
  LogLevel,
  Plugin,
  Prompt,
  PromptContext,
  Tool,
  ToolContext,
  type FlowCtxOf,
  type FrontMcpConfigInput,
} from '../../common';
import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

const ListToolsHook = FlowHooksOf('tools:list-tools');
const ListPromptsHook = FlowHooksOf('prompts:list-prompts');
const ToolHook = FlowHooksOf('tools:call-tool');

const seen: Record<string, string[]> = {};
const calls: string[] = [];

function toolNamed(name: string) {
  @Tool({ name, inputSchema: {} })
  class NamedTool extends ToolContext {
    async execute() {
      return { ok: true };
    }
  }
  return NamedTool;
}

function promptNamed(name: string) {
  @Prompt({ name, arguments: [] })
  class NamedPrompt extends PromptContext {
    async execute() {
      return { messages: [] };
    }
  }
  return NamedPrompt;
}

/** Hides `internal_*` tools and prompts, records what it saw, and audits the calls it runs for. */
@Plugin({ name: 'hide-internal' })
class HideInternal extends DynamicPlugin<{ label: string }> {
  constructor(readonly options: { label: string }) {
    super();
  }

  @ListToolsHook.Did('findTools')
  hide(ctx: FlowCtxOf<'tools:list-tools'>) {
    const tools = ctx.state.tools ?? [];
    seen[`${this.options.label}:tools`] = tools.map(({ tool }) => tool.name);
    ctx.state.set(
      'tools',
      tools.filter(({ tool }) => !tool.name.startsWith('internal_')),
    );
  }

  @ListPromptsHook.Did('findPrompts')
  hidePrompts(ctx: FlowCtxOf<'prompts:list-prompts'>) {
    const prompts = ctx.state.prompts ?? [];
    seen[`${this.options.label}:prompts`] = prompts.map(({ prompt }) => prompt.name);
    ctx.state.set(
      'prompts',
      prompts.filter(({ prompt }) => !prompt.name.startsWith('internal_')),
    );
  }

  @ToolHook.Will('parseInput')
  audit(ctx: FlowCtxOf<'tools:call-tool'>) {
    calls.push(`${this.options.label}:${String(ctx.rawInput && (ctx.rawInput as any).request?.params?.name)}`);
  }
}

/** Reads the whole list, as CodeCall and Skilled OpenAPI do. */
@Plugin({ name: 'whole-list' })
class WholeList {
  @ListToolsHook.Did('findTools', { appliesTo: 'all-apps' })
  readAll(ctx: FlowCtxOf<'tools:list-tools'>) {
    seen['whole:tools'] = (ctx.state.tools ?? []).map(({ tool }) => tool.name);
  }
}

/** Adds a copy of its app's first tool at the end of its slice. */
@Plugin({ name: 'adds-one' })
class AddsOne {
  @ListToolsHook.Did('findTools', { priority: 10 })
  add(ctx: FlowCtxOf<'tools:list-tools'>) {
    const tools = ctx.state.tools ?? [];
    if (tools.length > 0) ctx.state.set('tools', [...tools, tools[0]]);
  }
}

/** Sees the apps no instance of it covers. */
@Plugin({ name: 'uncovered-list' })
class UncoveredList extends DynamicPlugin<{ label: string }> {
  constructor(readonly options: { label: string }) {
    super();
  }

  @ListToolsHook.Did('findTools', { appliesTo: 'uncovered-apps' })
  readUncovered(ctx: FlowCtxOf<'tools:list-tools'>) {
    seen[`uncovered:${this.options.label}`] = (ctx.state.tools ?? []).map(({ tool }) => tool.name);
  }
}

/** Reads its second tool, behind a filter that asks for two: the filter and the hook see the same slice. */
@Plugin({ name: 'second-tool' })
class SecondTool {
  @ListToolsHook.Did('findTools', { filter: (ctx) => (ctx.state.tools ?? []).length >= 2 })
  readSecond(ctx: FlowCtxOf<'tools:list-tools'>) {
    seen['second:tools'] = [(ctx.state.tools ?? [])[1].tool.name];
  }
}

@App({ id: 'solo', name: 'Solo', tools: [toolNamed('solo_tool')], plugins: [SecondTool] })
class SoloApp {}

@App({ id: 'pair', name: 'Pair', tools: [toolNamed('pair_one'), toolNamed('pair_two')], plugins: [SecondTool] })
class PairApp {}

@App({
  id: 'billing',
  name: 'Billing',
  tools: [toolNamed('charge'), toolNamed('internal_ledger')],
  prompts: [promptNamed('internal_billing_prompt'), promptNamed('invoice')],
  plugins: [HideInternal.init({ label: 'billing' }), WholeList, UncoveredList.init({ label: 'billing' })],
})
class BillingApp {}

@App({
  id: 'ops',
  name: 'Ops',
  tools: [toolNamed('internal_health'), toolNamed('restart')],
  prompts: [promptNamed('internal_ops_prompt')],
})
class OpsApp {}

@App({ id: 'audit', name: 'Audit', tools: [toolNamed('trail')], plugins: [UncoveredList.init({ label: 'audit' })] })
class AuditApp {}

@App({ id: 'growth', name: 'Growth', tools: [toolNamed('grow')], plugins: [AddsOne] })
class GrowthApp {}

/** Removes one tool by name from its app's tools with `removeTool`. */
@Plugin({ name: 'removes-by-name' })
class RemovesByName extends DynamicPlugin<{ name: string }> {
  constructor(readonly options: { name: string }) {
    super();
  }

  @ListToolsHook.Did('filterByAuthorities')
  remove(ctx: FlowCtxOf<'tools:list-tools'>) {
    (ctx as unknown as { removeTool(name: string): void }).removeTool(this.options.name);
  }
}

@App({
  id: 'refunds',
  name: 'Refunds',
  tools: [toolNamed('refund'), toolNamed('void')],
  plugins: [RemovesByName.init({ name: 'refund' })],
})
class RefundsApp {}

@App({
  id: 'payouts',
  name: 'Payouts',
  tools: [toolNamed('refund'), toolNamed('void')],
  plugins: [RemovesByName.init({ name: 'void' })],
})
class PayoutsApp {}

@Tool({ name: 'shared_query', inputSchema: {} })
class SharedQueryTool extends ToolContext {
  async execute() {
    return { ok: true };
  }
}

@Plugin({ name: 'shared-query', tools: [SharedQueryTool] })
class SharedQueryPlugin {}

@Tool({ name: 'shared_query', inputSchema: {} })
class OtherQueryTool extends ToolContext {
  async execute() {
    return { other: true };
  }
}

@Plugin({ name: 'other-query', tools: [OtherQueryTool] })
class OtherQueryPlugin {}

@App({ id: 'left', name: 'Left', tools: [toolNamed('left_tool')], plugins: [SharedQueryPlugin] })
class LeftApp {}

@App({ id: 'right', name: 'Right', tools: [toolNamed('right_tool')], plugins: [SharedQueryPlugin] })
class RightApp {}

@App({ id: 'odd', name: 'Odd', tools: [toolNamed('odd_tool')], plugins: [OtherQueryPlugin] })
class OddApp {}

const quiet = { level: LogLevel.Off, enableConsole: false };

async function serve(apps: FrontMcpConfigInput['apps']): Promise<DirectMcpServer> {
  return FrontMcpInstance.createDirect({ info: { name: 'own-app-hooks', version: '1.0.0' }, apps, logging: quiet });
}

describe("an app's plugin hooks see only that app's entries", () => {
  let server: DirectMcpServer | undefined;

  beforeEach(() => {
    for (const key of Object.keys(seen)) delete seen[key];
    calls.length = 0;
  });

  afterEach(async () => {
    await server?.dispose();
    server = undefined;
  });

  it("runs an app's list hook on its own tools, and keeps the other apps' and the order", async () => {
    server = await serve([BillingApp, OpsApp]);
    const { tools } = await server.listTools();

    expect(seen['billing:tools']).toEqual(['charge', 'internal_ledger']);
    expect(tools.map((tool) => tool.name)).toEqual(['charge', 'internal_health', 'restart']);
  });

  it('gives an all-apps hook the whole list', async () => {
    server = await serve([BillingApp, OpsApp]);
    await server.listTools();

    expect(seen['whole:tools']).toEqual(['charge', 'internal_health', 'restart']);
  });

  it("gives an uncovered-apps hook its app and the apps no instance of it covers, not a covered app's", async () => {
    server = await serve([BillingApp, OpsApp, AuditApp]);
    await server.listTools();

    // Each instance: its own app's tools, and Ops', which no instance covers; never the other covered app's
    // (HideInternal ran first on billing's slice)
    expect(seen['uncovered:billing']).toEqual(['charge', 'internal_health', 'restart']);
    expect(seen['uncovered:audit']).toEqual(['internal_health', 'restart', 'trail']);
  });

  it("puts an item a hook adds after its app's last item", async () => {
    server = await serve([GrowthApp, OpsApp]);
    const { tools } = await server.listTools();

    expect(tools.map((tool) => tool.name).slice(0, 2)).toEqual(['grow', 'grow']);
    expect(tools.map((tool) => tool.name).slice(2)).toEqual(['internal_health', 'restart']);
  });

  it("checks a list hook's filter on the app's own slice, the state the hook gets", async () => {
    server = await serve([SoloApp, OpsApp]);
    const { tools } = await server.listTools();

    expect(seen['second:tools']).toBeUndefined();
    expect(tools.map((tool) => tool.name)).toEqual(['internal_health', 'restart', 'solo_tool']);

    await server.dispose();
    server = await serve([PairApp, OpsApp]);
    await server.listTools();

    expect(seen['second:tools']).toEqual(['pair_two']);
  });

  it('scopes the prompts list the same way', async () => {
    server = await serve([BillingApp, OpsApp]);
    const { prompts } = await server.listPrompts();

    expect(seen['billing:prompts']).toEqual(['internal_billing_prompt', 'invoice']);
    expect(prompts.map((prompt) => prompt.name)).toEqual(['invoice', 'internal_ops_prompt']);
  });

  it("runs no app's call hooks for a tool name no app has", async () => {
    server = await serve([BillingApp, OpsApp]);
    await server.callTool('charge', {});
    await server.callTool('no_such_tool', {}).catch(() => undefined);

    expect(calls).toEqual(['billing:charge']);
  });

  it("keeps another app's tool of a name an app's hook removed with removeTool", async () => {
    server = await serve([RefundsApp, PayoutsApp]);
    const { tools } = await server.listTools();

    expect(tools.map((tool) => tool.name).sort()).toEqual(['payouts.refund', 'refunds.void']);
  });

  it('lists the tool one plugin installed on two apps contributes once, and serves it', async () => {
    server = await serve([LeftApp, RightApp]);
    const { tools } = await server.listTools();

    expect(tools.filter((tool) => tool.name === 'shared_query')).toHaveLength(1);
    expect((await server.callTool('shared_query', {})).structuredContent).toEqual({ ok: true });
  });

  it('fails startup when two different plugins contribute a tool under one name', async () => {
    await expect(serve([LeftApp, OddApp])).rejects.toThrow(
      /tool "shared_query" comes from plugin "shared-query" \(SharedQueryTool\) and plugin "other-query" \(OtherQueryTool\)/,
    );
  });
});
