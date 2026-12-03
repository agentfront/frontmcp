// file: libs/sdk/src/skill/sep-2640/sep-2640.skill-name.ts

/**
 * The Agent Skills name rules, and the name a skill registered at runtime is published under when its
 * own name breaks them: SEP-2640 requires a skill's `skill://` path to end in a name that follows them.
 */

import type { FrontMcpLogger, SkillEntry } from '../../common';
import { PublicMcpError } from '../../errors';
import { SKILLS_ENTRY_IN_2, warnSkillsDeprecation } from './sep-2640.deprecations';
import { buildSkillUri } from './sep-2640.uri';

/** The longest name the Agent Skills rules allow. */
export const SKILL_NAME_MAX_LENGTH = 64;

/** Lowercase letters and digits, in words joined by single hyphens. */
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Whether `name` follows the Agent Skills name rules. */
export function isAgentSkillName(name: string): boolean {
  return name.length <= SKILL_NAME_MAX_LENGTH && SKILL_NAME_PATTERN.test(name);
}

function withoutTrailingHyphens(name: string): string {
  let end = name.length;
  while (end > 0 && name[end - 1] === '-') end--;
  return name.slice(0, end);
}

/** A name that follows the rules, derived from a skill id: `Pet_Catalog.v2` becomes `pet-catalog-v2`. */
export function agentSkillNameFrom(id: string): string {
  const words = id
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);
  return withoutTrailingHyphens(words.join('-').slice(0, SKILL_NAME_MAX_LENGTH)) || 'skill';
}

/** `name`, or `name` with the first numeric suffix that `taken` does not hold. */
export function freeAgentSkillName(name: string, taken: ReadonlySet<string>): string {
  for (let attempt = 1; ; attempt++) {
    const suffix = attempt === 1 ? '' : `-${attempt}`;
    const candidate = `${withoutTrailingHyphens(name.slice(0, SKILL_NAME_MAX_LENGTH - suffix.length))}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Aliases a skill registered at runtime does not answer to, because a skill registered before it already does. */
const withheldAliases = new WeakMap<SkillEntry, ReadonlySet<string>>();

/**
 * The deprecated single-segment aliases a skill's `skill://` URIs also answer to: the id of a skill addressed by its
 * name, or the name and id of a skill published under a name derived from its id. One that a skill registered before
 * it already answers to is withheld, so each alias names one skill.
 */
export function skillAliases(skill: SkillEntry): string[] {
  const { id, name } = skill.metadata;
  const path = skill.getSkillPath();
  const candidates = isAgentSkillName(name) ? (path === name ? [id] : []) : [name, id];
  const withheld = withheldAliases.get(skill);
  return candidates.filter((alias): alias is string => !!alias && alias !== path && !withheld?.has(alias));
}

/** Whether a skill registered at runtime is published under a name derived from its id, not its own name. */
const isRenamed = (skill: SkillEntry) =>
  skill.metadata.skillPath?.length === 1 && skill.getSkillPath() !== skill.metadata.name;

/**
 * Publish a skill registered at runtime: when its name breaks the rules, under a name derived from its id, suffixed
 * when a skill served beside it (`namespaces`, less those `leaving` in the same change) has that path or id; and
 * withhold each alias a skill served beside it already answers to.
 *
 * A path a skill is published under is its own: a skill served at the path of another, where one of them is
 * published under a derived name, is refused. Returns the skills `leaving` in the same change that are served at the
 * new skill's path, which the registry removes with it.
 */
export function publishRuntimeSkill(
  skill: SkillEntry,
  namespaces: readonly SkillEntry[][],
  leaving: ReadonlySet<SkillEntry>,
): SkillEntry[] {
  const all = namespaces.flat().filter((other) => other !== skill);
  const others = all.filter((other) => !leaving.has(other));
  if (!isAgentSkillName(skill.metadata.name)) {
    const taken = new Set<string>();
    for (const other of others) {
      taken.add(other.getSkillPath());
      if (other.metadata.id) taken.add(other.metadata.id);
    }
    skill.metadata.skillPath = [
      freeAgentSkillName(agentSkillNameFrom(skill.metadata.id ?? skill.metadata.name), taken),
    ];
  }
  const path = skill.getSkillPath();
  const sharesPath = (other: SkillEntry) => other.getSkillPath() === path && (isRenamed(other) || isRenamed(skill));
  const owner = others.find(sharesPath);
  if (owner) {
    throw new PublicMcpError(
      `registerSkillContent: skills "${skill.metadata.name}" and "${owner.metadata.name}" would both be served at ` +
        `${buildSkillUri(skill.getSkillPathSegments(), 'SKILL.md')}. Give one of them another id or name.`,
      'INVALID_PARAMS',
    );
  }
  const answered = new Set(others.flatMap(skillAliases));
  const withheld = skillAliases(skill).filter((alias) => answered.has(alias));
  if (withheld.length > 0) withheldAliases.set(skill, new Set(withheld));
  return all.filter((other) => leaving.has(other) && sharesPath(other));
}

/** Ids of the skills already reported as published under a name derived from their id. */
const reportedSkillIds = new Set<string>();

/**
 * Say what 2.0 changes for a skill registered at runtime: once per process, that the change it makes is announced
 * with the deprecated `notifications/skills/list_changed`; for each alias withheld from it, which skill:// URI it
 * does not answer to; and once per skill id, that it is published under a name derived from its id.
 */
export function announceRuntimeSkill(logger: Pick<FrontMcpLogger, 'warn'>, skill: SkillEntry): void {
  warnSkillsDeprecation(logger, 'skillsListChanged');
  const id = skill.metadata.id ?? skill.metadata.name;
  for (const alias of withheldAliases.get(skill) ?? []) {
    logger.warn(
      `${buildSkillUri([alias], 'SKILL.md')} already answers for another skill, so skill "${skill.metadata.name}" ` +
        `(id "${id}") is read only at ${buildSkillUri(skill.getSkillPathSegments(), 'SKILL.md')} and its other URIs.`,
    );
  }
  if (!skill.metadata.skillPath || reportedSkillIds.has(id)) return;
  reportedSkillIds.add(id);
  const aliases = skillAliases(skill).map((alias) => buildSkillUri([alias], 'SKILL.md'));
  logger.warn(
    `Skill "${skill.metadata.name}" (id "${id}") has a name that breaks the Agent Skills rules (lowercase ` +
      `letters, digits and single hyphens, up to 64 characters), so it is published at ` +
      `${buildSkillUri(skill.getSkillPathSegments(), 'SKILL.md')}. ${aliases.join(' and ')} still read, but ` +
      `are deprecated and will stop resolving in 2.0, which also refuses such names. See ${SKILLS_ENTRY_IN_2}`,
  );
}
