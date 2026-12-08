import { FlowHooksOf, Plugin, type FlowCtxOf } from '@frontmcp/sdk';

const HttpHook = FlowHooksOf('http:request');

/** When the closing stages of each `http:request` ran, by the tool it called (`mcp-name`). */
export const closedRequests: Array<{ name: string; at: number }> = [];

/** Records each `http:request` whose closing stages ran: a streamed call's run once its stream ends or is cancelled. */
@Plugin({ name: 'closing-audit' })
export class ClosingAuditPlugin {
  @HttpHook.Did('finalize')
  closed(ctx: FlowCtxOf<'http:request'>) {
    const headers = (ctx.rawInput as { request?: { headers?: Record<string, unknown> } }).request?.headers ?? {};
    const name = headers['mcp-name'];
    if (typeof name === 'string') closedRequests.push({ name, at: Date.now() });
  }
}
