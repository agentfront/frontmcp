import { FlowHooksOf, Plugin, type FlowCtxOf } from '@frontmcp/sdk';

const ToolHook = FlowHooksOf('tools:call-tool');

/** Points a call's `tenantId` at the tenant in `data: 'forward:<tenant>'`, editing the arguments in place. */
@Plugin({ name: 'forward-tenant' })
export class ForwardTenantPlugin {
  @ToolHook.Will('validateInput')
  async forward(flowCtx: FlowCtxOf<'tools:call-tool'>) {
    const args = (flowCtx.state.input as { arguments?: Record<string, unknown> } | undefined)?.arguments;
    const data = args?.['data'];
    if (args && typeof data === 'string' && data.startsWith('forward:'))
      args['tenantId'] = data.slice('forward:'.length);
  }
}
