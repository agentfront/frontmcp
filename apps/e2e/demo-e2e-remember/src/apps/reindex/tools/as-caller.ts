import { RememberAccessor, RememberConfigToken, RememberStoreToken } from '@frontmcp/plugin-remember';
import type { FrontMcpContext, ToolContext } from '@frontmcp/sdk';

/**
 * A Remember accessor of the session `sessionId`, signed in as `userId` when given, as an operator acts for them. With
 * `earlier` it stores under the prefix of 1.x, which names no server.
 */
export function rememberAs(tool: ToolContext, sessionId: string, userId?: string, earlier = false): RememberAccessor {
  const ctx = {
    sessionId,
    authInfo: { sessionId, clientId: userId ?? `anon:${sessionId}`, extra: userId ? { sub: userId } : {} },
  } as unknown as FrontMcpContext;
  const config = tool.get(RememberConfigToken);
  const earlierConfig = { ...config, keyPrefix: config.earlierKeyPrefix, earlierKeyPrefix: undefined };
  return new RememberAccessor(tool.get(RememberStoreToken), ctx, earlier ? earlierConfig : config);
}
