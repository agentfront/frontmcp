import type { JSONRPCMessage, RequestId } from '@frontmcp/protocol';
import { randomUUID } from '@frontmcp/utils';

const JSON_RPC = '2.0';

export const rpcRequest = (requestId: RequestId, method: string, params?: Record<string, unknown>): JSONRPCMessage => ({
  jsonrpc: JSON_RPC,
  id: requestId ?? randomUUID(),
  method,
  ...(params !== undefined && { params }),
});
