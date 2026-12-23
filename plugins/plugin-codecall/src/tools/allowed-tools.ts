import type { ToolContext, ToolEntry } from '@frontmcp/sdk';

import type CodeCallConfig from '../providers/code-call.config';
import { checkCodeCallToolAccess, isBlockedSelfReference, type CodeCallAccessOptions } from '../security';
import { toolsWithheldFromCaller } from '../security/codecall-discovery-authorities';

/** A tool a call reached: the name it was called by, and the full name of the tool that was. */
export interface ReachedTool {
  tool: string;
  fullName?: string;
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
 * would find, or whose name reaches another tool now.
 */
export async function toolNoLongerAllowed(
  { scope, authInfo, config, access, allowedTools }: ResultsCaller,
  tools: readonly ReachedTool[],
): Promise<string | undefined> {
  const withheld = await toolsWithheldFromCaller(scope, authInfo);
  const refused = tools.find(({ tool, fullName }) => {
    if (isBlockedSelfReference(tool)) return false;
    const judged = checkCodeCallToolAccess<ToolEntry>(scope, config, tool, access);
    if (!judged.allowed || withheld.has(judged.entry.fullName)) return true;
    if (fullName !== undefined && fullName !== judged.entry.fullName) return true;
    return allowedTools !== undefined && !allowedTools.has(tool);
  });
  return refused?.tool;
}
