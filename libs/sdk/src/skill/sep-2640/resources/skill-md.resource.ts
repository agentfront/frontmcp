// file: libs/sdk/src/skill/sep-2640/resources/skill-md.resource.ts

import { type ReadResourceResult } from '@frontmcp/protocol';

import { ResourceTemplate } from '../../../common';
import { ResourceContext, type ResourceCompletionResult } from '../../../common/interfaces';
import { markSkillResource, serveOnly } from '../../../resource/resource-precedence';
import { SkillResourceNotFoundError } from '../../errors/skill-resource-not-found.error';
import { filterSkillsByAuthorities } from '../../skill-authorities.helper';
import { filterServableSkills, isSkillServable } from '../../skill-filter.helper';
import { SKILL_MD_MIME_TYPE } from '../sep-2640.constants';
import {
  assertSkillReadable,
  findAndLoadSkillByPath,
  findExternalProviderSkill,
  findSkillByPath,
  getSepVisibleSkills,
  loadExternalProviderSkill,
  renderServedSkillMd,
  renderSkillMd,
} from '../sep-2640.resource-helpers';

type Params = { skillPath: string };

/**
 * `skill://{+skillPath}/SKILL.md` — SEP-2640 conformant SKILL.md endpoint.
 *
 * Returns the **raw** SKILL.md content (YAML frontmatter + markdown body)
 * so hosts can parse the result identically to a filesystem-sourced skill,
 * fulfilling the SEP's "Hosts: Unified Treatment" guidance.
 *
 * The `{+skillPath}` template variable matches one or more `/`-separated
 * path segments (RFC 6570 reserved expansion), supporting both flat
 * (`skill://git-workflow/SKILL.md`) and nested
 * (`skill://acme/billing/refunds/SKILL.md`) URI shapes.
 */
@ResourceTemplate({
  name: 'sep2640-skill-md',
  uriTemplate: 'skill://{+skillPath}/SKILL.md',
  description:
    "Read a skill's SKILL.md (raw YAML frontmatter + markdown body) per MCP SEP-2640. " +
    'Conformant clients parse the frontmatter identically to filesystem skills.',
  mimeType: SKILL_MD_MIME_TYPE,
})
export class Sep2640SkillMdResource extends ResourceContext<Params> {
  async skillPathCompleter(partial: string): Promise<ResourceCompletionResult> {
    const visible = getSepVisibleSkills(this.scope);
    const authorized = await filterSkillsByAuthorities(
      this.scope,
      visible,
      this.getAuthInfo() as Record<string, unknown>,
    );
    const skills = await filterServableSkills(this.scope, authorized);
    const paths = skills.map((s) => s.getSkillPath());
    const filtered = partial ? paths.filter((p) => p.toLowerCase().startsWith(partial.toLowerCase())) : paths;
    return { values: filtered, total: filtered.length };
  }

  async execute(uri: string, params: Params): Promise<ReadResourceResult> {
    return {
      contents: [
        {
          uri,
          mimeType: SKILL_MD_MIME_TYPE,
          text: await this.readSkillMd(params.skillPath),
        },
      ],
    };
  }

  /** The `SKILL.md` of the registered skill at `skillPath`, or else of one a read-only external provider serves there. */
  private async readSkillMd(skillPath: string): Promise<string> {
    const entry = findSkillByPath(this.scope, skillPath);
    const authInfo = this.getAuthInfo() as Record<string, unknown>;
    const uri = `skill://${skillPath}/SKILL.md`;
    if (!entry) {
      const external = await findExternalProviderSkill(this.scope, skillPath);
      if (external) {
        // Judged as a registered skill is: not found when the caller may not see it, else its authorities
        if (!(await isSkillServable(this.scope, external.entry))) throw new SkillResourceNotFoundError(uri);
        await assertSkillReadable(this.scope, external.entry, authInfo, uri);
        return renderSkillMd(this.scope, external.content, authInfo);
      }
    }
    // A hidden skill is judged before it loads, so a caller it is not for can't tell a failed load from an unknown skill
    if (entry?.metadata.hideFromDiscovery === true) await assertSkillReadable(this.scope, entry, authInfo, uri);
    const { loadResult, instance } = await findAndLoadSkillByPath(this.scope, skillPath);
    // An authority-gated skill the caller may not use reads as unknown (-32602)
    await assertSkillReadable(this.scope, instance, authInfo, uri);
    return renderServedSkillMd(this.scope, instance, loadResult.skill, authInfo);
  }
}

markSkillResource(Sep2640SkillMdResource);
serveOnly(Sep2640SkillMdResource, {
  serves: (scope, _uri, { skillPath }) => findSkillByPath(scope, skillPath) !== undefined,
  lookUp: async (scope, _uri, { skillPath }) => (await loadExternalProviderSkill(scope, skillPath)) !== undefined,
});
