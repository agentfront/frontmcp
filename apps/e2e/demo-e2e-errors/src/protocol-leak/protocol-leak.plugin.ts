import { ProtocolError } from '@modelcontextprotocol/server';

import { FlowCtxOf, Plugin, ToolHook } from '@frontmcp/sdk';

export const LEAKED_SECRET = 'postgres://admin:hunter2@orders-db.internal/orders';

/** A hook that lets a dependency's raw protocol error escape, as a database or HTTP client wrapper might. */
@Plugin({ name: 'protocol-leak' })
export class ProtocolLeakPlugin {
  @ToolHook.Will('execute')
  rejectFromDependency(flowCtx: FlowCtxOf<'tools:call-tool'>) {
    if (flowCtx.state.tool?.metadata.name !== 'get-ticket') return;
    throw new ProtocolError(-32602, `Invalid params: ${LEAKED_SECRET} refused the query`, {
      connection: LEAKED_SECRET,
    });
  }
}
