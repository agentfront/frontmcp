/**
 * The text an agent gets for a failure, for the plugin and for `registerWebMcpTools()`. This file doesn't import the SDK.
 */

interface ContentBlock {
  type: string;
  text?: unknown;
}

/** The text of a tool result: its text blocks, one per line. */
export function textOf(content: readonly ContentBlock[] | undefined): string {
  return (content ?? [])
    .map((block) => (block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter((text) => text.length > 0)
    .join('\n');
}

/**
 * The text of a public FrontMCP error as an MCP client gets it from a tool call, with its `To fix:` line; undefined for
 * any other error. A public error is told by its shape.
 */
export function publicTextOf(error: unknown): string | undefined {
  const failure = error as
    { isPublic?: unknown; toMcpError?: () => { content: readonly ContentBlock[] } } | null | undefined;
  if (failure?.isPublic !== true || typeof failure.toMcpError !== 'function') return undefined;
  return textOf(failure.toMcpError().content);
}
