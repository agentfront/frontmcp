import { SKILL_URI_SCHEME } from './sep-2640/sep-2640.constants';

/**
 * Build a `skill://` URI from skill path segments and an optional file path.
 *
 * @example
 * buildSkillUri(['git-workflow'], 'SKILL.md') // skill://git-workflow/SKILL.md
 * buildSkillUri(['acme', 'billing', 'refunds'], 'templates/email.md')
 *   // skill://acme/billing/refunds/templates/email.md
 */
export function buildSkillUri(skillPathSegments: string[], filePath?: string): string {
  if (skillPathSegments.length === 0) {
    throw new Error('skill path must contain at least one segment (the skill name)');
  }
  const skillPath = skillPathSegments.map(encodeURIComponent).join('/');
  if (!filePath) {
    return `${SKILL_URI_SCHEME}${skillPath}`;
  }
  // file path is server-controlled; encode each segment but keep slashes
  const encodedFile = filePath
    .split('/')
    .filter((s) => s.length > 0)
    .map(encodeURIComponent)
    .join('/');
  return `${SKILL_URI_SCHEME}${skillPath}/${encodedFile}`;
}
