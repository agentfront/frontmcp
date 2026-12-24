import { sha256Hex } from '@frontmcp/utils';

import type { SkillEntry } from '../../common';
import type ToolRegistry from '../../tool/tool.registry';
import { firstToolsByName } from '../skill-filter.helper';
import { toolSchemasOf } from '../skill-http.utils';
import type { SkillLoadResult } from '../skill-storage.interface';

const digestOf = (madeFrom: unknown) => sha256Hex(JSON.stringify(madeFrom));

/** A digest of all that `/llm.txt` prints of `skills`. */
export function llmTxtDigest(skills: readonly SkillEntry[]): string {
  return digestOf(
    skills.map((skill) => [
      skill.name,
      skill.getDescription(),
      skill.getToolNames(),
      skill.metadata.tags,
      skill.metadata.license,
    ]),
  );
}

/** A digest of all that `/llm_full.txt` prints of the skills `loaded` for a caller, their tools' schemas included. */
export function llmFullTxtDigest(loaded: readonly SkillLoadResult[], tools: ToolRegistry): string {
  const toolsByName = firstToolsByName(tools.getTools(true));
  return digestOf(
    loaded.map(({ skill, availableTools, missingTools }) => [
      skill,
      missingTools,
      availableTools.map((name) => {
        const tool = toolsByName.get(name);
        return [name, tool && toolSchemasOf(tool)];
      }),
    ]),
  );
}

/** `body` as the cache keeps it: prefixed with the digest of what it was made from. */
export function toCachedDocument(body: string, digest: string): string {
  return `${digest}\n${body}`;
}

/** The body of a cached document made from what `digest` names; null for one made from anything else, or none. */
export function fromCachedDocument(cached: string | null, digest: string): string | null {
  const prefix = `${digest}\n`;
  return cached?.startsWith(prefix) ? cached.slice(prefix.length) : null;
}
