// file: libs/sdk/src/skill/sep-2640/sep-2640.skill-name.ts

/**
 * The Agent Skills name and description rules. SEP-2640 requires a skill's `skill://` path to end in a name that
 * follows them, so every way a skill is registered checks them.
 */

/** The longest name the Agent Skills rules allow. */
export const SKILL_NAME_MAX_LENGTH = 64;

/** The longest description the Agent Skills rules allow. */
export const SKILL_DESCRIPTION_MAX_LENGTH = 1024;

/** Lowercase letters and digits, in words joined by single hyphens. */
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Whether `name` follows the Agent Skills name rules. */
export function isAgentSkillName(name: string): boolean {
  return name.length <= SKILL_NAME_MAX_LENGTH && SKILL_NAME_PATTERN.test(name);
}

/** The Agent Skills rule a skill's name or description breaks, or undefined when both follow them. */
export function brokenAgentSkillRule(skill: { name: string; description?: string }): string | undefined {
  if (!isAgentSkillName(skill.name)) {
    return (
      `name "${skill.name}" breaks the Agent Skills rules: lowercase letters, digits and single hyphens, ` +
      `up to ${SKILL_NAME_MAX_LENGTH} characters`
    );
  }
  const description = skill.description?.trim() ?? '';
  if (description.length === 0) return `skill "${skill.name}" has no description`;
  if ((skill.description ?? '').length > SKILL_DESCRIPTION_MAX_LENGTH) {
    return `description of skill "${skill.name}" is over ${SKILL_DESCRIPTION_MAX_LENGTH} characters`;
  }
  return undefined;
}
