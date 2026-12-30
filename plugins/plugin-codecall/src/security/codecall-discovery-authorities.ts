// file: plugins/plugin-codecall/src/security/codecall-discovery-authorities.ts

import {
  FrontMcpContextStorage,
  isEntryEnabled,
  switchesOf,
  type FrontMcpContext,
  type SwitchedEntry,
  type SwitchesScope,
  type ToolEntry,
} from '@frontmcp/sdk';

/**
 * The caller's `authorities` applied to what CodeCall's discovery returns (search, describe, a script's `getTool`,
 * the skill searches), as `tools/list` and the skill listings apply them: without request input, and an entry whose
 * policy fails to answer is withheld. Without an authorities engine nothing is withheld.
 */

/** The part of a scope that evaluates `authorities`, and lists its tools. */
interface AuthoritiesScope {
  authoritiesEngine?: { evaluate(authorities: unknown, context: unknown): Promise<{ granted: boolean }> };
  authoritiesContextBuilder?: { build(authInfo: Record<string, unknown>, input?: Record<string, unknown>): unknown };
  tools?: { getTools?(includeHidden?: boolean): ReadonlyArray<{ name: string; fullName: string; metadata?: unknown }> };
}

/** Whether an entry's `authorities` let the caller discover it, or call it with `input`; true when it declares none. */
async function isDiscoverable(
  scope: AuthoritiesScope,
  metadata: unknown,
  authInfo: Record<string, unknown>,
  input?: Record<string, unknown>,
): Promise<boolean> {
  const authorities = (metadata as { authorities?: unknown } | undefined)?.authorities;
  const engine = scope.authoritiesEngine;
  const contextBuilder = scope.authoritiesContextBuilder;
  if (!authorities || !engine || !contextBuilder) return true;
  try {
    return (await engine.evaluate(authorities, contextBuilder.build(authInfo, input))).granted;
  } catch {
    return false;
  }
}

/** Whether a tool's `authorities` let this caller call it with `args`, read as the call flow reads them: as parsed, else as sent. */
export function isCallAllowed(scope: unknown, authInfo: unknown, tool: ToolEntry, args: unknown): Promise<boolean> {
  const sent = (args ?? {}) as Record<string, unknown>;
  let input = sent;
  try {
    input = tool.parseInput({ name: tool.name, arguments: sent }) ?? sent;
  } catch {
    // The call flow judges them as sent, then refuses them
  }
  const callerAuthInfo = (authInfo ?? {}) as Record<string, unknown>;
  return isDiscoverable((scope ?? {}) as AuthoritiesScope, tool.metadata, callerAuthInfo, input);
}

/** The names and full names of the scope's tools whose `authorities` withhold them from this caller. */
export async function toolsWithheldByAuthorities(scope: unknown, authInfo: unknown): Promise<Set<string>> {
  const authoritiesScope = (scope ?? {}) as AuthoritiesScope;
  const withheld = new Set<string>();
  if (!authoritiesScope.authoritiesEngine || !authoritiesScope.authoritiesContextBuilder) return withheld;
  const callerAuthInfo = (authInfo ?? {}) as Record<string, unknown>;
  for (const tool of authoritiesScope.tools?.getTools?.(true) ?? []) {
    if (await isDiscoverable(authoritiesScope, tool.metadata, callerAuthInfo)) continue;
    withheld.add(tool.name);
    withheld.add(tool.fullName);
  }
  return withheld;
}

/** The names and full names of the scope's tools whose `enabled` is off for this request. */
export async function toolsSwitchedOff(scope: unknown, context: FrontMcpContext | undefined): Promise<Set<string>> {
  const switchesScope = (scope ?? {}) as SwitchesScope & AuthoritiesScope;
  const switchedOff = new Set<string>();
  for (const tool of switchesScope.tools?.getTools?.(true) ?? []) {
    if (await isEntryEnabled(switchesOf(switchesScope, 'tools', tool as SwitchedEntry), context)) continue;
    switchedOff.add(tool.name);
    switchedOff.add(tool.fullName);
  }
  return switchedOff;
}

/** The context of the request a scope serves now, when it has one. */
function requestContextOf(scope: unknown): FrontMcpContext | undefined {
  try {
    return (scope as { providers: { get(token: unknown): FrontMcpContextStorage } }).providers
      .get(FrontMcpContextStorage)
      .getStore();
  } catch {
    return undefined;
  }
}

/** Whether a tool's `enabled` is off for the request the scope serves now. */
export async function isSwitchedOffNow(scope: unknown, tool: ToolEntry): Promise<boolean> {
  const switches = switchesOf((scope ?? {}) as SwitchesScope, 'tools', tool as SwitchedEntry);
  return !(await isEntryEnabled(switches, requestContextOf(scope)));
}

/** The names and full names of the scope's tools whose `enabled` is off for the request the scope serves now. */
export function toolsSwitchedOffNow(scope: unknown): Promise<Set<string>> {
  return toolsSwitchedOff(scope, requestContextOf(scope));
}

/** The tools CodeCall's discovery withholds from this caller: by their `authorities`, or an `enabled` that is off. */
export async function toolsWithheldFromCaller(scope: unknown, authInfo: unknown): Promise<Set<string>> {
  const [byAuthorities, bySwitches] = await Promise.all([
    toolsWithheldByAuthorities(scope, authInfo),
    toolsSwitchedOffNow(scope),
  ]);
  return new Set([...byAuthorities, ...bySwitches]);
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
