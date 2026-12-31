import { App, Plugin, ToolHook, ToolNotFoundError, type FlowCtxOf } from '@frontmcp/sdk';

/** Lets clients call no tool of another app, wherever the hook of a plugin that covers them all is asked. */
@Plugin({ name: 'guard' })
class GuardPlugin {
  @ToolHook.Did('findTool', { appliesTo: 'uncovered-apps' })
  async refuseToolsOfOthers({ state }: FlowCtxOf<'tools:call-tool'>) {
    if (state.tool) throw new ToolNotFoundError(state.tool.name);
  }
}

@App({ name: 'Guard', plugins: [GuardPlugin] })
export class GuardApp {}
