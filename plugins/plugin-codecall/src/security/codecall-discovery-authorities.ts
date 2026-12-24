// file: plugins/plugin-codecall/src/security/codecall-discovery-authorities.ts

import {
  authoritiesHiding,
  FrontMcpContextStorage,
  isEntryEnabled,
  isToolRefusedTo,
  switchesOf,
  type FrontMcpContext,
  type SwitchedEntry,
  type SwitchesScope,
  type ToolEntry,
} from '@frontmcp/sdk';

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

/** Whether the `enabled` of a tool is off for the request a scope serves now. */
export async function isSwitchedOff(scope: unknown, tool: SwitchedEntry): Promise<boolean> {
  const switches = switchesOf((scope ?? {}) as SwitchesScope, 'tools', tool);
  return !(await isEntryEnabled(switches, requestContextOf(scope)));
}

/**
 * Whether a tool is switched off, or its `authorities` refuse this caller: a call with `args`, or, without them, one with
 * any arguments.
 */
export async function isOutOfReach(
  scope: unknown,
  authInfo: unknown,
  tool: ToolEntry,
  args?: object,
): Promise<boolean> {
  if (await isSwitchedOff(scope, tool)) return true;
  const judging = (scope ?? {}) as Parameters<typeof isToolRefusedTo>[0];
  return isToolRefusedTo(judging, tool, { ...(authInfo ?? {}) }, args as Record<string, unknown> | undefined);
}

/** The names CodeCall calls the tools by whose `enabled` is off for this request, and their full names. */
export async function toolsSwitchedOff(scope: unknown, context: FrontMcpContext | undefined): Promise<Set<string>> {
  const switchesScope = (scope ?? {}) as SwitchesScope & AuthoritiesScope;
  const switchedOff = new Set<string>();
  const callNameOf = callNamesOf(scope);
  for (const tool of switchesScope.tools?.getTools?.(true) ?? []) {
    if (await isEntryEnabled(switchesOf(switchesScope, 'tools', tool as SwitchedEntry), context)) continue;
    switchedOff.add(callNameOf(tool));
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

/** The tools CodeCall's discovery withholds from this caller: by their `authorities`, or an `enabled` that is off. */
export async function toolsWithheldFromCaller(scope: unknown, authInfo: unknown): Promise<Set<string>> {
  const [byAuthorities, bySwitches] = await Promise.all([
    toolsWithheldByAuthorities(scope, authInfo),
    toolsSwitchedOff(scope, requestContextOf(scope)),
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
