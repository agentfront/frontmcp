// file: plugins/plugin-codecall/src/security/codecall-dispatch.ts

import { getRunningTool, ToolNotFoundError, type FrontMcpLogger, type ToolEntry } from '@frontmcp/sdk';

/**
 * Marks the call context of a `tools:call-tool` run that CodeCall itself dispatched
 * (`codecall.execute`, `codecall.invoke`). A symbol, so no request a client sends can carry it.
 */
const CODECALL_DISPATCH = Symbol('frontmcp.codecall.dispatch');

/** The tool CodeCall judged for a call it makes. */
export interface JudgedCall {
  /** The name the call is sent under. */
  name: string;
  /** Whether a tool of the call flow is the judged one (see `isJudgedTool`). */
  isJudged(found: ToolEntry): boolean;
  logger?: Pick<FrontMcpLogger, 'warn'>;
}

type AssertJudgedTool = (found: ToolEntry) => void;

interface CodeCallDispatchMarks {
  internalCall?: unknown;
  [CODECALL_DISPATCH]?: AssertJudgedTool;
}

/**
 * The call context CodeCall passes to `tools:call-tool`, marked as CodeCall's own dispatch of the judged tool. Another
 * tool than that one does not run: the flow gives `beforeCreate` the tool it is about to build, after every hook that
 * can switch it. What is added is not enumerable, so it never shows up when the context is logged or serialized.
 */
export function asCodeCallDispatch<T extends object>(ctx: T, { name, isJudged, logger }: JudgedCall): T {
  const assertJudged: AssertJudgedTool = (found) => {
    if (isJudged(found)) return;
    logger?.warn('refused a call CodeCall judged for another tool', { tool: found.fullName });
    throw new ToolNotFoundError(name);
  };
  return Object.defineProperties(ctx, {
    [CODECALL_DISPATCH]: { value: assertJudged, enumerable: false },
    beforeCreate: { value: assertJudged, enumerable: false },
  });
}

/** Throws when CodeCall dispatched the call for another tool than `found`; a call that is not CodeCall's own passes. */
export function assertDispatchedFor(ctx: unknown, found: ToolEntry): void {
  if (typeof ctx !== 'object' || ctx === null) return;
  (ctx as CodeCallDispatchMarks)[CODECALL_DISPATCH]?.(found);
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
