// file: libs/sdk/src/skill/sep-2640/sep-2640.builders.ts

/**
 * Raw `SKILL.md` serialisation (frontmatter + body) so MCP-served skill content equals the filesystem form, per the
 * "Hosts: Unified Treatment" guidance in SEP-2640.
 */

import * as yaml from '#js-yaml';

import type { SkillAction, SkillContent } from '../../common/interfaces';

/**
 * Frontmatter fields preserved when serialising back to SKILL.md.
 * Order is intentional: matches the agentskills.io spec field order so
 * round-tripped files look natural.
 */
type SerializableFrontmatter = Record<string, unknown>;

function buildFrontmatter(skill: SkillContent): SerializableFrontmatter {
  const fm: SerializableFrontmatter = {
    name: skill.name,
    description: skill.description,
  };
  if (skill.license) fm['license'] = skill.license;
  if (skill.compatibility) fm['compatibility'] = skill.compatibility;
  if (skill.allowedTools) fm['allowed-tools'] = skill.allowedTools;
  if (skill.specMetadata && Object.keys(skill.specMetadata).length > 0) {
    fm['metadata'] = skill.specMetadata;
  }
  if (skill.tools && skill.tools.length > 0) {
    fm['tools'] = skill.tools.map((t) => {
      if (!t.purpose && !t.required) return t.name;
      const entry: Record<string, unknown> = { name: t.name };
      if (t.purpose) entry['purpose'] = t.purpose;
      if (t.required) entry['required'] = t.required;
      return entry;
    });
  }
  if (skill.parameters && skill.parameters.length > 0) {
    fm['parameters'] = skill.parameters;
  }
  if (skill.examples && skill.examples.length > 0) {
    fm['examples'] = skill.examples;
  }
  return fm;
}

/**
 * Serialise a SkillContent back to SKILL.md form (YAML frontmatter + body).
 *
 * This is what `resources/read` returns for `skill://<name>/SKILL.md` so
 * hosts can parse the result identically to a filesystem skill — fulfilling
 * SEP-2640's "Unified Treatment of Filesystem and MCP Skills" guidance.
 *
 * Note: instructions may contain references / examples tables that the
 * SDK auto-appends when loading; for the SEP route we restore the *raw*
 * body. Callers that already have raw instructions (e.g. parsed from a
 * SKILL.md file) should pass `rawInstructions` to bypass any reconstructed
 * content.
 */
export function serializeSkillMd(skill: SkillContent, rawInstructions?: string, actions?: SkillMdActions): string {
  const fm = buildFrontmatter(skill);
  const yamlBlock = yaml
    .dump(fm, {
      lineWidth: -1, // don't wrap long lines (descriptions, allowed-tools)
      noRefs: true,
      sortKeys: false,
    })
    .trimEnd();

  const body = (rawInstructions ?? skill.instructions).trimEnd();
  const actionsSection = actions && actions.actions.length > 0 ? `\n\n${buildActionsSection(actions)}` : '';
  return `---\n${yamlBlock}\n---\n\n${body}${actionsSection}\n`;
}

/** The actions `SKILL.md` lists after the instructions, and the hint on how to run them. */
export interface SkillMdActions {
  hint: string;
  actions: readonly SkillAction[];
}

function buildActionsSection({ hint, actions }: SkillMdActions): string {
  const sections = actions.map((action) =>
    [
      `### ${action.actionId}`,
      action.summary,
      ...(action.description ? [action.description.trimEnd()] : []),
      `Input:\n\n${jsonBlock(action.inputJsonSchema)}`,
      `Output:\n\n${jsonBlock(action.outputJsonSchema)}`,
    ].join('\n\n'),
  );
  return ['## Actions', hint, ...sections].join('\n\n');
}

function jsonBlock(value: unknown): string {
  return '```json\n' + JSON.stringify(value, null, 2) + '\n```';
}
