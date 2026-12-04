import { App, ListToolsHook, Plugin, Tool, ToolContext, ToolHook, type FlowCtxOf, type ToolType } from '@frontmcp/sdk';

/** The tool names this app's call hook ran for, in order. */
const calledFor: string[] = [];

/** Installed on billing: hides `internal_*` tools and records the calls its hook runs for. */
@Plugin({ name: 'hide-internal', description: "Hides its app's internal_* tools" })
class HideInternalPlugin {
  @ListToolsHook.Did('findTools')
  hide(ctx: FlowCtxOf<'tools:list-tools'>) {
    ctx.state.set(
      'tools',
      (ctx.state.tools ?? []).filter(({ tool }) => !tool.name.startsWith('internal_')),
    );
  }

  @ToolHook.Will('parseInput')
  record(ctx: FlowCtxOf<'tools:call-tool'>) {
    const name = (ctx.rawInput as { request?: { params?: { name?: unknown } } } | undefined)?.request?.params?.name;
    calledFor.push(String(name));
  }
}

function plainTool(name: string): ToolType {
  @Tool({ name, description: `The ${name} tool`, inputSchema: {} })
  class PlainTool extends ToolContext {
    async execute() {
      return { tool: name };
    }
  }
  return PlainTool;
}

@Tool({ name: 'hook-calls', description: "The calls billing's hook ran for", inputSchema: {} })
class HookCallsTool extends ToolContext {
  async execute() {
    return { calledFor: calledFor.splice(0) };
  }
}

@App({
  id: 'billing',
  name: 'billing',
  plugins: [HideInternalPlugin],
  tools: [plainTool('charge'), plainTool('internal_ledger'), HookCallsTool],
})
export class BillingApp {}

/** No plugin: billing's list hook must not hide its internal_health. */
@App({ id: 'ops', name: 'ops', tools: [plainTool('internal_health'), plainTool('restart')] })
export class OpsApp {}
