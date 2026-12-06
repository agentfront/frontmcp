import { FlowHooksOf, Plugin } from '@frontmcp/sdk';

/** Every tools/call that reached an app hook, in order. */
export const auditedToolCalls: string[] = [];

const CallToolHook = FlowHooksOf('tools:call-tool');

@Plugin({ name: 'call-audit' })
export class CallAuditPlugin {
  @CallToolHook.Will('parseInput')
  recordCall() {
    auditedToolCalls.push('tools/call');
  }
}
