// file: libs/sdk/src/skill/read-skill/listed-skills.ts

import type { ScopeEntry, SkillEntry } from '../../common';
import { getExternalProviderSkills, getSepVisibleSkills } from '../sep-2640/sep-2640.resource-helpers';
import { readySkillCatalog } from '../skill-catalog-source';
import { externalSkillEntry } from '../skill-external-entry';
import { skillsVisibleTo } from '../skill-instructions.helper';

/** The caller the skills are listed for: its auth info, and the surface it calls on. */
export interface SkillReader {
  authInfo?: unknown;
  surface?: unknown;
}

/** The skills this caller may discover, as `skills/list` has them, once a plugin's runtime skills had time to load. */
export async function skillsListedTo(scope: ScopeEntry, reader: SkillReader): Promise<SkillEntry[]> {
  await readySkillCatalog(scope);
  const candidates = [...getSepVisibleSkills(scope), ...(await externalSkills(scope))];
  return skillsVisibleTo(scope, reader, candidates);
}

/** The skills a read-only external provider lists; none when it does not answer, which is logged. */
async function externalSkills(scope: ScopeEntry): Promise<SkillEntry[]> {
  try {
    const listed = await getExternalProviderSkills(scope);
    return listed
      .filter(({ visibility, hideFromDiscovery }) => visibility !== 'http' && hideFromDiscovery !== true)
      .map((metadata) => externalSkillEntry(scope, metadata));
  } catch (error) {
    scope.logger.warn('read_skill: left out the skills of the external provider, which did not list them', {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}
