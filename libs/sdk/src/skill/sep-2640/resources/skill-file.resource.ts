// file: libs/sdk/src/skill/sep-2640/resources/skill-file.resource.ts

import { type ReadResourceResult } from '@frontmcp/protocol';

import { ResourceTemplate } from '../../../common';
import { ResourceContext, type ResourceCompletionResult } from '../../../common/interfaces';
import { serveOnly } from '../../../resource/resource-precedence';
import { filterSkillsByAuthorities } from '../../skill-authorities.helper';
import { filterServableSkills } from '../../skill-filter.helper';
import { readSkillFile } from '../sep-2640.read';
import { findSkillOfFile, getSepVisibleSkills } from '../sep-2640.resource-helpers';

type Params = { skillPath: string; filePath: string };

/**
 * `skill://{+skillPath}/{+filePath}` — generic sub-file resource per SEP-2640.
 *
 * Exposes any file inside a skill directory: references, examples, scripts,
 * assets, top-level files like `LICENSE`, etc. The SKILL.md route is matched
 * by a more specific template (`Sep2640SkillMdResource`) and handled there;
 * this template covers everything else.
 *
 * Path traversal is blocked at the resolver layer
 * (`readSkillFileByPath`), and `..` / `.` segments in `filePath` are
 * rejected outright.
 */
@ResourceTemplate({
  name: 'sep2640-skill-file',
  uriTemplate: 'skill://{+skillPath}/{+filePath}',
  description:
    'Read any file inside a skill directory (references, examples, scripts, assets, ' +
    'top-level files) per MCP SEP-2640. Path traversal is rejected.',
})
export class Sep2640SkillFileResource extends ResourceContext<Params> {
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

  async filePathCompleter(partial: string): Promise<ResourceCompletionResult> {
    // We can't scope to a particular skill (MCP completion doesn't pass other
    // template variables yet), so collect file paths across all visible
    // skills. Filter by partial to keep the list small.
    const visible = getSepVisibleSkills(this.scope);
    const authorized = await filterSkillsByAuthorities(
      this.scope,
      visible,
      this.getAuthInfo() as Record<string, unknown>,
    );
    const skills = await filterServableSkills(this.scope, authorized);
    const seen = new Set<string>();
    for (const skill of skills) {
      try {
        const content = await skill.load();
        for (const ref of content.resolvedReferences ?? []) {
          if (ref.filename) seen.add(`references/${ref.filename}`);
        }
        for (const ex of content.resolvedExamples ?? []) {
          if (ex.filename) seen.add(`examples/${ex.filename}`);
        }
      } catch {
        // skip unloadable skills
      }
    }
    const all = Array.from(seen).sort();
    const filtered = partial ? all.filter((p) => p.toLowerCase().startsWith(partial.toLowerCase())) : all;
    return { values: filtered, total: filtered.length };
  }

  async execute(uri: string, params: Params): Promise<ReadResourceResult> {
    return readSkillFile(this.scope, uri, params, this.getAuthInfo() as Record<string, unknown>);
  }
}

serveOnly(Sep2640SkillFileResource, {
  serves: (scope, _uri, { skillPath, filePath }) => findSkillOfFile(scope, { skillPath, filePath }).skill !== undefined,
});
