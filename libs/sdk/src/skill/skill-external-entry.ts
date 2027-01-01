// file: libs/sdk/src/skill/skill-external-entry.ts

import type { ScopeEntry, SkillEntry } from '../common';
import type { SkillContent } from '../common/interfaces';
import type { SkillMetadata } from '../common/metadata';
import { SkillKind } from '../common/records';
import type ProviderRegistry from '../provider/provider.registry';
import { createSkillInstance } from './skill.instance';

/** The owner of an external provider's skills when the scope's skill registry names none. */
const EXTERNAL_SKILLS_OWNER = Symbol('external-skills');

/**
 * A skill an external provider serves, as an entry the visibility rules judge the way they judge a registered skill:
 * its `authorities`, `availableWhen` and `hideFromDiscovery`, and the `skills:filter` flow. The provider's metadata,
 * or the content it loaded, is the entry's metadata.
 */
export function externalSkillEntry(scope: Pick<ScopeEntry, 'skills'>, skill: SkillMetadata | SkillContent): SkillEntry {
  // The entry is only judged, never loaded: it needs the scope, not the providers a skill's own code would use. They are
  // below no app's, so it belongs to none.
  const providers = { getActiveScope: () => scope, subtreeBelow: () => undefined } as unknown as ProviderRegistry;
  return createSkillInstance(
    {
      kind: SkillKind.VALUE,
      provide: Symbol(`external-skill:${skill.id ?? skill.name}`),
      metadata: skill as SkillMetadata,
    },
    providers,
    scope.skills?.owner ?? { kind: 'scope', id: 'external-skills', ref: EXTERNAL_SKILLS_OWNER },
  );
}
