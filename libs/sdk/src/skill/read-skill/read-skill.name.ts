// file: libs/sdk/src/skill/read-skill/read-skill.name.ts

import type { ToolEntry } from '../../common';
import { toolAliasesOf } from '../../common/utils/tool-lookup.utils';
import { EntryValidationError } from '../../errors';
import { READ_SKILL_TOOL_NAME } from '../skill-instructions.helper';

/** Refuse a tool of the server under the name of the tool `skillsConfig.tool` adds: a call would reach one of the two. */
export function assertReadSkillNameIsFree(tools: readonly ToolEntry[]): void {
  const taken = tools.find(
    (tool) => tool.name === READ_SKILL_TOOL_NAME || toolAliasesOf(tool).includes(READ_SKILL_TOOL_NAME),
  );
  if (!taken) return;
  throw new EntryValidationError(
    'Tool',
    `skillsConfig.tool adds a tool named "${READ_SKILL_TOOL_NAME}", and the ${taken.owner.kind} "${taken.owner.id}" ` +
      `has one by that name too. Rename that tool, or remove skillsConfig.tool`,
  );
}
