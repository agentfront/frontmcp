// file: libs/sdk/src/tool/ui/app-only-tools.ts

/** Whether a tool is for its MCP Apps page only: its `_meta.ui.visibility` (SEP-1865) leaves out `'model'`. */
export function isAppOnlyTool(metadata: { _meta?: Record<string, unknown> }): boolean {
  return visibilityOf(metadata)?.includes('model') === false;
}

/** Whether a tool is not for a page to call: its `_meta.ui.visibility` leaves out `'app'`. */
export function isModelOnlyTool(metadata: { _meta?: Record<string, unknown> }): boolean {
  return visibilityOf(metadata)?.includes('app') === false;
}

function visibilityOf(metadata: { _meta?: Record<string, unknown> }): unknown[] | undefined {
  const ui = metadata._meta?.['ui'];
  const visibility: unknown = typeof ui === 'object' && ui !== null ? Reflect.get(ui, 'visibility') : undefined;
  return Array.isArray(visibility) ? visibility : undefined;
}

/** The first platform known for the caller, in the order given: what it negotiated before a user-agent guess. */
export function knownPlatformOf(...platforms: Array<string | undefined>): string | undefined {
  return platforms.find((platform) => platform !== undefined && platform !== 'unknown');
}

/** Whether the client of a request renders MCP Apps pages, by its context, its session and its session's token. */
export function clientRendersAppPages(
  scope: { notifications?: { getPlatformType(sessionId: string, authInfo?: object): string } },
  context: { platformType?: string } | undefined,
  authInfo: { sessionId?: unknown; sessionIdPayload?: { platformType?: string } },
): boolean {
  const { sessionId, sessionIdPayload } = authInfo;
  const ofSession =
    typeof sessionId === 'string' ? scope.notifications?.getPlatformType(sessionId, authInfo) : undefined;
  return rendersAppPages(knownPlatformOf(context?.platformType, ofSession, sessionIdPayload?.platformType), authInfo);
}

/**
 * Whether a client on this platform renders MCP Apps pages, so a tool for the page alone is listed and callable. ChatGPT
 * is known by its name; a client in process, such as that of `connectOpenAI()`, does when it declares MCP Apps.
 */
export function rendersAppPages(platformType: string | undefined, authInfo: object | undefined): boolean {
  if (platformType === 'ext-apps') return true;
  const { transport } = (authInfo ?? {}) as { transport?: { type?: string } };
  return platformType === 'openai' && transport?.type !== 'in-memory';
}
