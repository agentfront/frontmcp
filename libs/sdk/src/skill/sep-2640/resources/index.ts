// file: libs/sdk/src/skill/sep-2640/resources/index.ts

/**
 * SEP-2640 (Skills Extension) MCP resources.
 *
 * Two resource templates:
 *   - `skill://{+skillPath}/SKILL.md`    — raw SKILL.md       (Sep2640SkillMdResource)
 *   - `skill://{+skillPath}/{+filePath}` — generic sub-files  (Sep2640SkillFileResource)
 *
 * Order matters at registration time: the SKILL.md template MUST be
 * registered before the generic file template so the more-specific match
 * wins.
 */

import type { ResourceEntry, ScopeEntry } from '../../../common';
import type { CallSurface } from '../../../common/availability';
import { SkillResourceNotFoundError } from '../../errors/skill-resource-not-found.error';
import { assertSkillCatalogLoaded } from '../../skill-catalog-source';
import { isSkillServable } from '../../skill-filter.helper';
import {
  assertSkillReadable,
  findExternalProviderSkill,
  findSkillByPath,
  findSkillOfFile,
} from '../sep-2640.resource-helpers';
import { Sep2640SkillFileResource } from './skill-file.resource';
import { Sep2640SkillMdResource } from './skill-md.resource';

export { Sep2640SkillFileResource, Sep2640SkillMdResource };

/**
 * Constructor type for SEP-2640 resource classes. The concrete resource
 * classes (`Sep2640SkillMdResource`, `Sep2640SkillFileResource`) are MCP
 * `ResourceTemplate` subclasses; consumers register them via `registerDynamicResource`.
 */
export type Sep2640ResourceCtor = typeof Sep2640SkillMdResource | typeof Sep2640SkillFileResource;

/**
 * Get all SEP-2640 conformance resources in registration-priority order.
 * The SKILL.md template comes first; the generic file template is last so
 * SKILL.md is matched by its dedicated route.
 */
export function getSep2640Resources(): Sep2640ResourceCtor[] {
  return [Sep2640SkillMdResource, Sep2640SkillFileResource];
}

/**
 * Refuse a `skill://` URI one of these templates matches when no skill the caller may use is at its path, with the
 * error a read of it gives. Any other template passes. The caller is the one of `authInfo`, on `surface`.
 */
export async function assertTemplateServesSkill(
  scope: ScopeEntry,
  { instance, params }: { instance: ResourceEntry; params: Record<string, string> },
  uri: string,
  { authInfo, surface }: { authInfo: Record<string, unknown>; surface: CallSurface | undefined },
): Promise<void> {
  const templates: unknown[] = getSep2640Resources();
  if (!templates.includes(instance.record.provide)) return;
  const { skillPath, filePath } = params;
  const registeredSkill = () =>
    filePath === undefined ? findSkillByPath(scope, skillPath) : findSkillOfFile(scope, { skillPath, filePath })?.skill;
  let skill = registeredSkill() ?? (await findExternalProviderSkill(scope, skillPath))?.entry;
  if (!skill) {
    await assertSkillCatalogLoaded(scope);
    skill = registeredSkill();
  }
  if (!skill || !(await isSkillServable(scope, skill, undefined, surface))) throw new SkillResourceNotFoundError(uri);
  await assertSkillReadable(scope, skill, authInfo, uri);
}
