import { sha256Hex } from '@frontmcp/utils';

import type { SkillEntry } from '../../common';

/**
 * A digest of the skills a document lists and of the tools switched off when it was made, so the document is never
 * served for another set of skills or of tools.
 */
function catalogDigest(skills: readonly SkillEntry[], toolsOff: readonly string[]): string {
  const skillNames = skills.map((skill) => skill.fullName || skill.name).sort();
  return sha256Hex(JSON.stringify(toolsOff.length === 0 ? skillNames : { skills: skillNames, toolsOff }));
}

/** `body`, made from `skills` while `toolsOff` were switched off, as the cache keeps it: prefixed with their digest. */
export function toCachedDocument(
  body: string,
  skills: readonly SkillEntry[],
  toolsOff: readonly string[] = [],
): string {
  return `${catalogDigest(skills, toolsOff)}\n${body}`;
}

/** The body of a cached document made from exactly `skills` and `toolsOff`; null for one made from others, or none. */
export function fromCachedDocument(
  cached: string | null,
  skills: readonly SkillEntry[],
  toolsOff: readonly string[] = [],
): string | null {
  const prefix = `${catalogDigest(skills, toolsOff)}\n`;
  return cached?.startsWith(prefix) ? cached.slice(prefix.length) : null;
}
