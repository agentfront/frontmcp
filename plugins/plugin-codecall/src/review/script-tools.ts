import type { ScriptAnalysis } from '@enclave-vm/core/worker';

import type { ScopeEntry, ToolEntry } from '@frontmcp/sdk';

import { isKeptValueCall } from '../kept-values/kept-value-script';
import { callNamesOf, resolveCodeCallTool } from '../security/codecall-tool-policy';
import { buildToolNamespaces } from '../utils/build-tool-namespaces';

/** The tools the names in a script reach when it is reviewed: what the review, and an approval of the script, are for. */
export interface ScriptTools {
  /** Each name the script can call a tool by, with the full name of the tool it reaches, or null where it reaches none. */
  readonly names: Readonly<Record<string, string | null>>;
  /** The names the script writes that are not the name of the tool they reach, with that name. */
  readonly otherNames: Readonly<Record<string, string>>;
  /** The full name of the tool `name` reached. */
  reached(name: string): string | undefined;
}

/** A script as its review reads it. */
export interface ReviewedScript {
  code: string;
  analysis: ScriptAnalysis;
}

/** Where the names of a script are looked up. */
export interface ScriptToolsScope extends Partial<Pick<ScopeEntry, 'providers'>> {
  tools: { getTools(includeHidden: boolean): ToolEntry[] };
}

function toolsOfNames(
  written: readonly string[],
  others: readonly string[],
  toolOf: (name: string) => ToolEntry | undefined,
  nameOf: (tool: ToolEntry) => string,
): ScriptTools {
  const tools = new Map([...written, ...others].map((name) => [name, toolOf(name)]));
  const otherNames = written.flatMap((name) => {
    const tool = tools.get(name);
    return tool && nameOf(tool) !== name && tool.fullName !== name ? [[name, nameOf(tool)] as const] : [];
  });
  return {
    names: Object.fromEntries([...tools].map(([name, tool]) => [name, tool?.fullName ?? null])),
    otherNames: Object.fromEntries(otherNames),
    reached: (name) => (tools.has(name) ? tools.get(name) : toolOf(name))?.fullName,
  };
}

/** The names of the tool calls the analysis lists. */
function writtenNamesOf({ toolCalls }: ScriptAnalysis): string[] {
  return toolCalls.flatMap(({ toolName }) => (toolName && !isKeptValueCall(toolName) ? [toolName] : []));
}

/**
 * The names a script can call tools by besides those the analysis lists: every tool's, where the script computes a name
 * or has more calls than the analysis lists; else those of the namespaces its text mentions, which it can hold under
 * another name (`const held = crm`). An escape (`c\u0072m`) can spell any of them.
 */
function unlistedNamesOf({ code, analysis }: ReviewedScript, callable: readonly ToolEntry[], scope: unknown): string[] {
  if (!analysis.complete || analysis.toolCalls.some(({ toolName }) => toolName === null)) {
    const nameOf = callNamesOf(scope);
    return callable.flatMap((tool) => [nameOf(tool), ...(tool.metadata.aliases ?? [])]);
  }
  return Object.entries(buildToolNamespaces(callable).namespaces).flatMap(([namespace, methods]) =>
    code.includes(namespace) || code.includes('\\u') ? Object.values(methods) : [],
  );
}

/**
 * The tools a script reaches now, among the tools of `scope`, of which a script may call the ones `isCallable` allows.
 * They are looked up in the tools as they are at this moment, whatever is registered or removed afterwards.
 */
export function scriptToolsOf(
  script: ReviewedScript,
  { tools, providers }: ScriptToolsScope,
  isCallable: (tool: ToolEntry) => boolean,
): ScriptTools {
  const registered = [...tools.getTools(true)];
  const scope = { tools: { getTools: () => registered }, providers };
  return toolsOfNames(
    writtenNamesOf(script.analysis),
    unlistedNamesOf(script, registered.filter(isCallable), scope),
    (name) => resolveCodeCallTool<ToolEntry>(scope, name),
    callNamesOf(scope),
  );
}

/** The tools of the one-call script a `codecall.invoke` stands for: the one its call was judged for. */
export function invokedToolsOf(
  { analysis }: ReviewedScript,
  toolOf: (name: string) => ToolEntry | undefined,
  scope: unknown,
): ScriptTools {
  return toolsOfNames(writtenNamesOf(analysis), [], toolOf, callNamesOf(scope));
}
