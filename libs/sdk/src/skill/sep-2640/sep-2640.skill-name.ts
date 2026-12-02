// file: libs/sdk/src/skill/sep-2640/sep-2640.skill-name.ts

/**
 * The Agent Skills name rules, and the name a skill registered at runtime is published under when its
 * own name breaks them: SEP-2640 requires a skill's `skill://` path to end in a name that follows them.
 */

import type { FrontMcpLogger, SkillEntry } from '../../common';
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

/** Ids of the skills already reported as published under a name derived from their id. */
const reportedSkillIds = new Set<string>();

/** Warn, once per skill id, that a skill registered at runtime is published under a name derived from its id. */
export function warnPublishedUnderAnotherName(logger: Pick<FrontMcpLogger, 'warn'>, skill: SkillEntry): void {
  const id = skill.metadata.id ?? skill.metadata.name;
  if (reportedSkillIds.has(id)) return;
  reportedSkillIds.add(id);
  const aliases = [...new Set([skill.metadata.name, id])]
    .filter((alias) => alias !== skill.getSkillPath())
    .map((alias) => buildSkillUri([alias], 'SKILL.md'));
  logger.warn(
    `Skill "${skill.metadata.name}" (id "${id}") has a name that breaks the Agent Skills rules (lowercase ` +
      `letters, digits and single hyphens, up to 64 characters), so it is published at ` +
      `${buildSkillUri(skill.getSkillPathSegments(), 'SKILL.md')}. ${aliases.join(' and ')} still read, but ` +
      `are deprecated and will stop resolving in 2.0, which also refuses such names.`,
  );
}
