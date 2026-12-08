import { RememberAccessor, RememberConfigToken, RememberStoreToken } from '@frontmcp/plugin-remember';
import type { FrontMcpContext, ToolContext } from '@frontmcp/sdk';

/** A Remember accessor of the session `sessionId`, signed in as `userId` when given, as an operator acts for them. */
export function rememberAs(tool: ToolContext, sessionId: string, userId?: string): RememberAccessor {
  const ctx = {
    sessionId,
    authInfo: { sessionId, clientId: userId ?? `anon:${sessionId}`, extra: userId ? { sub: userId } : {} },
  } as unknown as FrontMcpContext;
  return new RememberAccessor(tool.get(RememberStoreToken), ctx, tool.get(RememberConfigToken));
}
