import type { CallToolResult, DirectMcpServer } from '@frontmcp/sdk';

import { ApprovalOperationError, ApprovalRequiredError, type ApprovalRequiredData } from '../../approval';

/** A direct call's `isError` answer as an error: its text as the message, its `_meta` fields (`code`, ...). */
export class ToolAnswerError extends Error {
  readonly code?: string;

  constructor(readonly result: CallToolResult) {
    super(textOf(result));
    const { stack: _stack, ...meta } = (result._meta ?? {}) as Record<string, unknown>;
    Object.assign(this, meta);
  }
}

function textOf(result: CallToolResult): string {
  return result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
}

/** The error an `isError` answer carries: the plugin's own approval errors, rebuilt from `_meta`, or a ToolAnswerError. */
export function errorOfAnswer(result: CallToolResult): Error {
  const meta = (result._meta ?? {}) as { code?: string; approval?: ApprovalRequiredData; operation?: string };
  if (meta.approval) {
    const { tool, state, options } = meta.approval;
    return new ApprovalRequiredError({ toolId: tool, state, message: textOf(result), approvalOptions: options });
  }
  if (meta.code === 'APPROVAL_OPERATION_FAILED' && meta.operation) {
    const reason = textOf(result).replace(/^Approval \w+ failed: /, '');
    return new ApprovalOperationError(meta.operation as 'grant' | 'revoke' | 'query', reason);
  }
  return new ToolAnswerError(result);
}

/**
 * The server with a `callTool()` that rejects with the error an `isError` answer carries, as the direct server did
 * before it answered tool errors as MCP clients get them (#1705).
 */
export function throwingOnToolError<T extends DirectMcpServer>(server: T): T {
  const callTool: DirectMcpServer['callTool'] = async (...args) => {
    const result = await server.callTool(...args);
    if (result.isError) throw errorOfAnswer(result);
    return result;
  };
  return new Proxy(server, {
    get: (target, key, receiver) => (key === 'callTool' ? callTool : Reflect.get(target, key, receiver)),
  });
}
