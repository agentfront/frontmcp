// file: plugins/plugin-codecall/src/security/codecall-dispatch.ts

import { getRunningTool, type ToolEntry } from '@frontmcp/sdk';

/**
 * Marks the call context of a `tools:call-tool` run that CodeCall itself dispatched
 * (`codecall.execute`, `codecall.invoke`). A symbol, so no request a client sends can carry it.
 */
const CODECALL_DISPATCH = Symbol('frontmcp.codecall.dispatch');

/** Whether the tool the call flow found is the one CodeCall judged for the call (see `isJudgedTool`). */
export type IsJudgedTool = (found: ToolEntry) => boolean;

interface CodeCallDispatchMarks {
  internalCall?: unknown;
  [CODECALL_DISPATCH]?: IsJudgedTool;
}

/**
 * The call context CodeCall passes to `tools:call-tool`, marked as CodeCall's own dispatch of the tool `isJudged`
 * recognizes. The mark is not enumerable, so it never shows up when the context is logged or serialized.
 */
export function asCodeCallDispatch<T extends object>(ctx: T, isJudged: IsJudgedTool): T {
  return Object.defineProperty(ctx, CODECALL_DISPATCH, { value: isJudged, enumerable: false });
}

/** Whether CodeCall dispatched the call for another tool than `found`; false for a call that is not CodeCall's own. */
export function isDispatchedForAnotherTool(ctx: unknown, found: ToolEntry): boolean {
  if (typeof ctx !== 'object' || ctx === null) return false;
  const isJudged = (ctx as CodeCallDispatchMarks)[CODECALL_DISPATCH];
  return isJudged !== undefined && !isJudged(found);
}

/**
 * Whether a `tools:call-tool` run was dispatched in process rather than asked for by a client:
 * by CodeCall, by the SDK's trusted in-process dispatch (`this.callTool()` from a tool, agent or
 * job, which sets `internalCall`), or from inside a running tool. A client's own `tools/call`
 * (MCP, a widget, an in-page agent, `DirectMcpServer.callTool()`) is none of these.
 */
export function isInProcessDispatch(ctx: unknown): boolean {
  if (getRunningTool()) return true;
  if (typeof ctx !== 'object' || ctx === null) return false;
  const marks = ctx as CodeCallDispatchMarks;
  return marks[CODECALL_DISPATCH] !== undefined || marks.internalCall === true;
}
