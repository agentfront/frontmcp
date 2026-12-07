import type { CallToolResult } from '@frontmcp/protocol';

/** What a direct call's `isError` result reports: its text as the message, its `_meta` fields (`code`, ...), the result. */
export class ToolResultFailure extends Error {
  readonly code?: string;
  readonly result: CallToolResult;

  constructor(result: CallToolResult) {
    const text = (result.content ?? []).flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
    super(text);
    const { stack: _devStack, ...meta } = (result._meta ?? {}) as Record<string, unknown>;
    Object.assign(this, meta);
    this.result = result;
  }
}

/**
 * A `DirectMcpServer.callTool()` call that rejects with a {@link ToolResultFailure} when it answers an `isError` result,
 * for tests that assert what a tool failed with (`rejects.toMatchObject({ code: 'INVALID_OUTPUT' })`).
 */
export async function rejectOnToolError(call: Promise<CallToolResult>): Promise<CallToolResult> {
  const result = await call;
  if (result.isError) throw new ToolResultFailure(result);
  return result;
}
