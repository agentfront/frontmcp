import { FlowHooksOf, Plugin } from '@frontmcp/sdk';

/** The name of every tools/call that reached an app hook, in order. */
export const auditedToolCalls: string[] = [];

const CallToolHook = FlowHooksOf('tools:call-tool');

@Plugin({ name: 'call-audit' })
export class CallAuditPlugin {
  @CallToolHook.Will('findTool')
  recordCall(flowCtx: { rawInput?: { request?: { params?: { name?: string } } } }) {
    auditedToolCalls.push(flowCtx.rawInput?.request?.params?.name ?? '');
  }
}
