// file: libs/sdk/src/skill/sep-2640/sep-2640.deprecations.ts

/**
 * The parts of the draft Skills surface that SEP-2640 replaced. 1.x keeps each working and says once
 * per process, when it is first used, that 2.0 removes it (#1647).
 */

import type { FrontMcpLogger } from '../../common';

/** The entry of BREAKING_CHANGES.v2.md that describes the removals. */
export const SKILLS_ENTRY_IN_2 =
  'https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-008-skills-serve-only-the-mcp-skills-extension-sep-2640';

const DEPRECATIONS = {
  indexJson:
    'skill://index.json is deprecated and 2.0 removes it: list skills with skills/list, whose entries give each ' +
    "skill's SKILL.md URI and files.",
  skillsListChanged:
    'This server announces skills it adds or removes at runtime with notifications/skills/list_changed, which is ' +
    'deprecated and 2.0 stops sending: clients learn of them from notifications/resources/list_changed, which this ' +
    'server also sends.',
  skillsListParams:
    'The skills/list params offset, limit, tags, sortBy, sortOrder and includeHidden are deprecated and 2.0 ' +
    'removes them, with the result fields id, name, description, tags, priority, bundleVersion, total and hasMore: ' +
    'page with cursor and nextCursor, and read each skill from its uri, frontmatter and resources.',
} as const;

const given = new Set<string>();

/** Say once per process that a deprecated part of the draft Skills surface was used. */
export function warnSkillsDeprecation(logger: Pick<FrontMcpLogger, 'warn'>, part: keyof typeof DEPRECATIONS): void {
  warnOnce(logger, part, DEPRECATIONS[part]);
}

/** Say once per process, for each alias, that a deprecated alias URI of a skill was read. */
export function warnSkillAliasRead(logger: Pick<FrontMcpLogger, 'warn'>, alias: string, skillPath: string): void {
  warnOnce(
    logger,
    `alias:${alias}`,
    `skill://${alias}/ is a deprecated alias of skill://${skillPath}/ and 2.0 stops resolving it: read the skill ` +
      'at the URI skills/list and resources/list give.',
  );
}

function warnOnce(logger: Pick<FrontMcpLogger, 'warn'>, key: string, message: string): void {
  if (given.has(key)) return;
  given.add(key);
  logger.warn(`${message} See ${SKILLS_ENTRY_IN_2}`);
}
