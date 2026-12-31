// file: libs/sdk/src/skill/skill-authorities.helper.ts

/**
 * Skill authorities enforcement helpers.
 *
 * Mirrors the tool/resource enforcement pattern (`checkEntryAuthorities` for
 * single-entry deny and `filterByAuthorities` for discovery filtering) for the
 * `@Skill({ authorities })` metadata field. Because skills are served across
 * several surfaces (MCP `frontmcp/skills/load` + `frontmcp/skills/search` flows, SEP-2640
 * `skill://` resources, and the HTTP `/skills` API), the deny/filter logic is
 * centralised here so every surface enforces the same policy.
 *
 * Behaviour preserved from the rest of the framework:
 *   - When no authorities engine + context builder is configured on the scope,
 *     every check is a no-op (skills behave exactly as before).
 *   - Skills WITHOUT an `authorities` field are never gated.
 *
 * Discovery filtering ({@link filterSkillsByAuthorities}) evaluates policies
 * WITHOUT request input — `fromInput`/ReBAC-by-input conditions cannot be
 * evaluated at list time, mirroring the tool/resource list flows. Skill
 * authorities meant for discovery filtering should be role/permission/claims
 * based.
 */

import { AuthorityDeniedError, resolveRequiredScopes } from '@frontmcp/auth';

import { assertAppGranted, isAppGranted } from '../auth/app-grant';
import { AUTHORITIES_NOT_CONFIGURED } from '../builtin/authorities/authorities-not-configured';
import type { FrontMcpLogger, ScopeEntry, SkillEntry } from '../common';
import { isListedByAuthorities } from '../surface/entry-authorized';
import { appOwnerIdOf } from '../utils/lineage.utils';
import { SkillInstance } from './skill.instance';
import { isSameSkill } from './skill.utils';

/** Minimal duck-typed surface of the scope we rely on for authorities. */
type AuthoritiesScopeView = Pick<
  ScopeEntry,
  | 'authoritiesEngine'
  | 'authoritiesContextBuilder'
  | 'authoritiesScopeMapping'
  | 'apps'
  | 'auth'
  | 'fullPath'
  | 'skills'
> & { readonly logger?: Pick<FrontMcpLogger, 'warn'> };

/**
 * Normalise the request AuthInfo so the authorities context builder can read
 * claims from `authInfo.user`.
 *
 * Skills are enforced from surfaces that receive the **raw transport AuthInfo**
 * (`{ token, clientId, scopes, extra: { user, sessionId } }`) — namely the
 * SEP-2640 `skill://` resources and the `skills/*` MCP handlers. The shared
 * `AuthoritiesContextBuilder.build()` reads `authInfo.user`, which the
 * tool/resource FLOWS already receive lifted to the top level. To match that
 * behaviour without changing the shared builder, lift `extra.user` to
 * `authInfo.user` when the top-level `user` is absent. Already-normalised
 * AuthInfo (with a top-level `user`) is returned unchanged.
 */
export function normalizeAuthInfoForAuthorities(authInfo: Record<string, unknown>): Record<string, unknown> {
  if (authInfo['user']) return authInfo;
  const extra = authInfo['extra'] as Record<string, unknown> | undefined;
  const extraUser = extra?.['user'];
  if (extraUser) return { ...authInfo, user: extraUser };
  return authInfo;
}

/**
 * Read the `authorities` metadata declared on a skill entry, if any.
 * Returns undefined for skills that do not declare authorities.
 */
export function getSkillAuthorities(skill: SkillEntry): import('@frontmcp/auth').AuthoritiesMetadata | undefined {
  const metadata = skill.metadata as unknown as Record<string, unknown>;
  const authorities = metadata['authorities'];
  return authorities as import('@frontmcp/auth').AuthoritiesMetadata | undefined;
}

/** The app a skill belongs to; none for a skill an external provider serves. */
function appIdOf(scope: AuthoritiesScopeView, skill: SkillEntry): string | undefined {
  return appOwnerIdOf(scope.skills?.lineageOf?.(skill) ?? [], skill.owner);
}

/**
 * The skills the apps of the caller's token have. One that several apps register is served once, with the same text for
 * all of them, so the grant of any of them is enough, unless its class loads the text with the providers of its own app.
 */
function grantedSkills<T extends SkillEntry>(
  scope: AuthoritiesScopeView,
  skills: readonly T[],
  authInfo: unknown,
): T[] {
  const isGranted = (skill: SkillEntry) => isAppGranted(scope, appIdOf(scope, skill), authInfo);
  let granted: SkillEntry[] | undefined;
  return skills.filter((skill) => {
    if (isGranted(skill)) return true;
    if (skill instanceof SkillInstance && skill.loadsOwnContent()) return false;
    granted ??= scope.skills.getSkills(true).filter(isGranted);
    return granted.some((other) => isSameSkill(other.record, skill.record));
  });
}

/**
 * Assert that the caller is authorized to load/read the given skill: their token is granted the skill's app, and the
 * skill's `authorities` admit them.
 *
 * Mirrors `checkEntryAuthorities` for tools/resources: throws
 * `AuthorityDeniedError` (MCP code -32003) when the skill declares
 * `authorities` and the caller's claims do not satisfy the policy.
 *
 * No-op (resolves) when the skill declares no `authorities`. A skill that declares them while no
 * authorities engine/context builder is configured is refused.
 *
 * @param scope    The active scope (provides engine/context builder/scopeMapping).
 * @param skill    The skill entry being loaded/read.
 * @param authInfo Request AuthInfo (claims, roles, permissions).
 * @param input    Optional request input for ABAC/ReBAC `fromInput` conditions.
 */
export async function assertSkillAuthorized(
  scope: AuthoritiesScopeView,
  skill: SkillEntry,
  authInfo: Record<string, unknown>,
  input: Record<string, unknown> = {},
): Promise<void> {
  if (grantedSkills(scope, [skill], authInfo).length === 0) {
    assertAppGranted(scope, appIdOf(scope, skill), skill.name, authInfo);
  }
  const authorities = getSkillAuthorities(skill);
  if (!authorities) return;

  const engine = scope.authoritiesEngine;
  const ctxBuilder = scope.authoritiesContextBuilder;
  if (!engine || !ctxBuilder) {
    throw new AuthorityDeniedError({
      entryType: 'Skill',
      entryName: skill.fullName || skill.name,
      deniedBy: AUTHORITIES_NOT_CONFIGURED,
    });
  }

  const evalCtx = ctxBuilder.build(normalizeAuthInfoForAuthorities(authInfo), input);
  const result = await engine.evaluate(authorities, evalCtx);
  if (result.granted) return;

  // Resolve required scopes from scopeMapping when available (matches tools).
  let requiredScopes: string[] | undefined;
  const scopeMapping = scope.authoritiesScopeMapping;
  if (scopeMapping && result.denial) {
    requiredScopes = resolveRequiredScopes(result.denial, scopeMapping, authorities);
  }

  throw new AuthorityDeniedError({
    entryType: 'Skill',
    entryName: skill.fullName || skill.name,
    deniedBy: result.deniedBy ?? 'policy denied',
    denial: result.denial,
    requiredScopes,
  });
}

/**
 * Filter a list of skill entries down to those the caller is authorized to
 * discover. Mirrors `filterByAuthorities` for tools/resources.
 *
 * Skills of an app the caller's token was not granted are left out. The other
 * skills without `authorities` always pass. When no engine/context builder is
 * configured, every skill with `authorities` is left out. A skill whose policy
 * throws is left out and logged; the rest are still served.
 *
 * Evaluated WITHOUT request input: `fromInput`/ReBAC-by-input policies cannot
 * be evaluated during discovery and will therefore be treated as a denial when
 * they reference request input that is absent. Use role/permission/claims-based
 * authorities for skills that must remain discoverable.
 *
 * @param scope    The active scope (provides engine/context builder).
 * @param candidates The candidate skill entries.
 * @param authInfo Request AuthInfo (claims, roles, permissions).
 * @returns The subset of skills the caller is authorized to see.
 */
export async function filterSkillsByAuthorities<T extends SkillEntry>(
  scope: AuthoritiesScopeView,
  candidates: readonly T[],
  authInfo: Record<string, unknown>,
): Promise<T[]> {
  const skills = grantedSkills(scope, candidates, authInfo);
  const engine = scope.authoritiesEngine;
  const ctxBuilder = scope.authoritiesContextBuilder;
  if (!engine || !ctxBuilder) return skills.filter((skill) => !getSkillAuthorities(skill));

  // Evaluate each skill's policy (without request input) in parallel, keeping
  // the boolean grant per index so we can filter the original typed array and
  // preserve the element type `T`.
  const normalized = normalizeAuthInfoForAuthorities(authInfo);
  const grants = await Promise.all(
    skills.map(async (skill): Promise<boolean> => {
      const authorities = getSkillAuthorities(skill);
      if (!authorities) return true;
      return isListedByAuthorities(
        engine,
        ctxBuilder,
        authorities,
        normalized,
        skill.fullName || skill.name,
        scope.logger,
      );
    }),
  );

  return skills.filter((_, i) => grants[i]);
}
