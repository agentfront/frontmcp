import { isToolRefusedTo, type ToolContext, type ToolEntry } from '@frontmcp/sdk';

import type CodeCallConfig from '../providers/code-call.config';
import { checkCodeCallToolAccess, isBlockedSelfReference, type CodeCallAccessOptions } from '../security';
import { isSwitchedOff } from '../security/codecall-discovery-authorities';
import { toPlainJson } from '../utils/plain-json';

/** A tool a call reached: the name it was called by, and the full name of the tool that was. */
export interface ReachedTool {
  tool: string;
  fullName?: string;
  /** The arguments of the call, for a tool whose `authorities` may read them. */
  arguments?: Record<string, unknown>;
}

/** The call of `entry` by the name `tool`, as {@link toolNoLongerAllowed} judges it later. */
export function reachedToolOf(tool: string, entry: ToolEntry, args: unknown): ReachedTool {
  const { fullName, metadata } = entry;
  const isGuarded = (metadata as { authorities?: unknown }).authorities !== undefined;
  return { tool, fullName, ...(isGuarded && { arguments: toPlainJson<Record<string, unknown>>(args) ?? {} }) };
}

/** Who gets the results of earlier calls, and what the server decides about the caller's tools with. */
export interface ResultsCaller {
  scope: ToolContext['scope'];
  authInfo: ToolContext['authInfo'];
  config: CodeCallConfig;
  access: CodeCallAccessOptions;
  /** The script's own `allowedTools`. */
  allowedTools?: ReadonlySet<string>;
}

/**
 * The first of `tools`, whose recorded results the caller is to get, that the caller may no longer call, as a live call
 * would find with the arguments of that call, or whose name reaches another tool now. A record without its arguments
 * (of an earlier version) is judged as a call that sends none.
 */
export async function toolNoLongerAllowed(
  { scope, authInfo, config, access, allowedTools }: ResultsCaller,
  tools: readonly ReachedTool[],
): Promise<string | undefined> {
  for (const { tool, fullName, arguments: args = {} } of tools) {
    if (isBlockedSelfReference(tool)) continue;
    const judged = checkCodeCallToolAccess<ToolEntry>(scope, config, tool, access);
    if (!judged.allowed || (allowedTools && !allowedTools.has(tool))) return tool;
    const { entry } = judged;
    if (fullName !== undefined && fullName !== entry.fullName) return tool;
    if (await isSwitchedOff(scope, entry)) return tool;
    if (await isToolRefusedTo(scope, entry, { ...authInfo }, args)) return tool;
  }
  return undefined;
}
