import type { CallToolResult } from '@frontmcp/sdk';

/** A direct call's `isError` answer as an error: its text as the message, its `_meta` fields (`code`, `tool`, ...). */
export class ToolAnswerError extends Error {
  readonly code?: string;

  constructor(readonly result: CallToolResult) {
    super(result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n'));
    const { stack: _stack, ...meta } = (result._meta ?? {}) as Record<string, unknown>;
    Object.assign(this, meta);
  }
}

/** A `DirectMcpServer.callTool()` that rejects with a {@link ToolAnswerError} when it answers `isError`. */
export async function rejectOnToolError(call: Promise<CallToolResult>): Promise<CallToolResult> {
  const result = await call;
  if (result.isError) throw new ToolAnswerError(result);
  return result;
}
