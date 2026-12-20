import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';
import { sha256Hex } from '@frontmcp/utils';

const outputSchema = z.object({
  /** Whether the caller reached this tool through an MCP session (`initialize` era). */
  session: z.boolean(),
  /** A short digest of that session's id, to tell two sessions apart. */
  sessionDigest: z.string().optional(),
});

/**
 * Reports how the caller is connected. MCP 2026-07-28 requests carry no session,
 * so a gateway proxying with that revision sees `session: false`.
 */
@Tool({
  name: 'connection-info',
  description: 'Reports whether the request arrived through an MCP session',
  inputSchema: {},
  outputSchema,
})
export default class ConnectionInfoTool extends ToolContext {
  async execute(): Promise<z.infer<typeof outputSchema>> {
    const sessionId = this.context.verifiedSessionId;
    if (sessionId === undefined) return { session: false };
    return { session: true, sessionDigest: sha256Hex(sessionId).slice(0, 16) };
  }
}
