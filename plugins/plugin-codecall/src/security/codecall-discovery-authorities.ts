// file: plugins/plugin-codecall/src/security/codecall-discovery-authorities.ts

import { authoritiesHiding, isToolRefusedTo, type ToolContext, type ToolEntry } from '@frontmcp/sdk';

import { callNamesOf } from './codecall-tool-policy';

/**
 * The caller's `authorities` applied to what CodeCall's discovery returns (search, describe, a script's `getTool`,
 * the skill searches), as `tools/list` and the skill listings apply them: without request input, and an entry whose
 * policy fails to answer is withheld. Without an authorities engine nothing is withheld.
 */

/** The part of a scope that evaluates `authorities`, and lists its tools. */
interface AuthoritiesScope {
  authoritiesEngine?: { evaluate(authorities: unknown, context: unknown): Promise<{ granted: boolean }> };
  authoritiesContextBuilder?: { build(authInfo: Record<string, unknown>): unknown };
  tools?: { getTools?(includeHidden?: boolean): ReadonlyArray<{ name: string; fullName: string; metadata?: unknown }> };
}

/** Whether an entry's `authorities` let the caller discover it; true when it declares none. */
async function isDiscoverable(
  scope: AuthoritiesScope,
  metadata: unknown,
  authInfo: Record<string, unknown>,
): Promise<boolean> {
  const authorities = (metadata as { authorities?: unknown } | undefined)?.authorities;
  const engine = scope.authoritiesEngine;
  const contextBuilder = scope.authoritiesContextBuilder;
  if (!authorities || !engine || !contextBuilder) return true;
  try {
    return (await engine.evaluate(authorities, contextBuilder.build(authInfo))).granted;
  } catch {
    return false;
  }
}

/** The names CodeCall calls the tools by whose `authorities` withhold them from this caller, and their full names. */
export async function toolsWithheldByAuthorities(scope: unknown, authInfo: unknown): Promise<Set<string>> {
  const authoritiesScope = (scope ?? {}) as AuthoritiesScope;
  const withheld = new Set<string>();
  if (!authoritiesScope.authoritiesEngine || !authoritiesScope.authoritiesContextBuilder) return withheld;
  const callerAuthInfo = (authInfo ?? {}) as Record<string, unknown>;
  const callNameOf = callNamesOf(scope);
  for (const tool of authoritiesScope.tools?.getTools?.(true) ?? []) {
    if (await isDiscoverable(authoritiesScope, tool.metadata, callerAuthInfo)) continue;
    withheld.add(callNameOf(tool));
    withheld.add(tool.fullName);
  }
  return withheld;
}

/**
 * Which of `tools` are on for this caller: by their `enabled`, by every plugin that hooks `tools:filter`, as the
 * feature flags do, and for an anonymous caller by `publicAccess`.
 */
async function toolsSwitchedOn(scope: ToolContext['scope'], tools: ToolEntry[]): Promise<Set<ToolEntry>> {
  if (tools.length === 0) return new Set();
  const { tools: on } = await scope.runFlowForOutput('tools:filter', { tools });
  return new Set(on);
}

/**
 * Which of `tools` are on and not refused to this caller by their `authorities`: for a call with `args`, or, without
 * them, for one with any arguments.
 */
export async function toolsInReach(
  scope: ToolContext['scope'],
  authInfo: unknown,
  tools: ToolEntry[],
  args?: object,
): Promise<Set<ToolEntry>> {
  const inReach = await toolsSwitchedOn(scope, tools);
  for (const tool of inReach) {
    const refused = await isToolRefusedTo(scope, tool, { ...(authInfo ?? {}) }, args as Record<string, unknown>);
    if (refused) inReach.delete(tool);
  }
  return inReach;
}

/** Whether a call of the tool, with `args` or without them with any arguments, is out of reach (see {@link toolsInReach}). */
export async function isOutOfReach(
  scope: ToolContext['scope'],
  authInfo: unknown,
  tool: ToolEntry,
  args?: object,
): Promise<boolean> {
  return (await toolsInReach(scope, authInfo, [tool], args)).size === 0;
}

/** The names CodeCall calls the tools by that are not on for this request, and their full names. */
async function toolsSwitchedOff(scope: ToolContext['scope']): Promise<Set<string>> {
  const tools = scope.tools.getTools(true);
  const on = await toolsSwitchedOn(scope, tools);
  const callNameOf = callNamesOf(scope);
  return new Set(tools.filter((tool) => !on.has(tool)).flatMap((tool) => [callNameOf(tool), tool.fullName]));
}

/** The tools CodeCall's discovery withholds from this caller: by their `authorities`, or because they are not on for it. */
export async function toolsWithheldFromCaller(scope: ToolContext['scope'], authInfo: unknown): Promise<Set<string>> {
  const [byAuthorities, bySwitches] = await Promise.all([
    toolsWithheldByAuthorities(scope, authInfo),
    toolsSwitchedOff(scope),
  ]);
  return new Set([...byAuthorities, ...bySwitches]);
}

/**
 * Why the tool's `authorities` hide it from this caller, also with these arguments, as `tools/call` judges it: CodeCall
 * answers for it as for no such tool. Undefined where the caller may call it, or `authorities.scopeMapping` names the
 * scopes that would let them, which the refused call says.
 */
export function hidingFromCaller(
  caller: { scope: unknown; authInfo: unknown },
  tool: ToolEntry,
  args: Record<string, unknown> | undefined,
): Promise<string | undefined> {
  type Gate = Parameters<typeof authoritiesHiding>;
  return authoritiesHiding(caller.scope as Gate[0], tool, (caller.authInfo ?? {}) as Gate[2], args ?? {});
}

/** The skills whose `authorities` let this caller discover them, read with `extra.user` as `user`, as skill listings do. */
export async function skillsDiscoverableByAuthorities<T extends { metadata: unknown }>(
  scope: unknown,
  skills: readonly T[],
  authInfo: unknown,
): Promise<T[]> {
  const callerAuthInfo = (authInfo ?? {}) as Record<string, unknown>;
  const extraUser = (callerAuthInfo['extra'] as Record<string, unknown> | undefined)?.['user'];
  const normalized = callerAuthInfo['user'] || !extraUser ? callerAuthInfo : { ...callerAuthInfo, user: extraUser };
  const grants = await Promise.all(
    skills.map((skill) => isDiscoverable((scope ?? {}) as AuthoritiesScope, skill.metadata, normalized)),
  );
  return skills.filter((_skill, index) => grants[index]);
}
