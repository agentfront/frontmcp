// file: libs/sdk/src/skill/skill-instructions-url.ts

import { readTextWithLimit, withShownAddresses } from '@frontmcp/utils';

import { SkillInstructionFetchError } from '../errors';
import { SKILL_LIMITS } from './sep-2640/sep-2640.serving';
import { stripFrontmatter } from './skill-md-parser';

/** How long a URL of skill instructions may take, to the end of its answer. */
const INSTRUCTIONS_TIMEOUT_MS = 30_000;

/**
 * The instructions at `url`. A fetched SKILL.md carries its own front matter, which is left out as it is for a file, so
 * the served SKILL.md has only the front matter built from the skill's metadata.
 */
export async function fetchInstructions(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(INSTRUCTIONS_TIMEOUT_MS) }).catch((error: Error) => {
    const reason = withShownAddresses(error.message);
    throw reason === error.message ? error : new TypeError(reason);
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new SkillInstructionFetchError(url, response.status, response.statusText);
  }
  return stripFrontmatter(await readTextWithLimit(response, SKILL_LIMITS.bytes));
}
