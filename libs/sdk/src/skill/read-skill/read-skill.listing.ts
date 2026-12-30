// file: libs/sdk/src/skill/read-skill/read-skill.listing.ts

/**
 * What each caller is told of `read_skill`: `tools/list` names the skills this caller may see in its description, and
 * lists the tool only to a caller who may see one.
 */

import { FlowHooksOf, type FlowCtxOf, type ScopeEntry, type ToolEntry } from '../../common';
import { FrontMcpContextStorage } from '../../context';
import { getCallSurface } from '../../context/call-surface';
import { findSkillCatalogSource } from '../skill-catalog-source';
import { buildCompactSkillsLine, catalogOf, READ_SKILL_POINTERS } from '../skill-instructions.helper';
import { skillsListedTo, type SkillReader } from './listed-skills';
import { READ_SKILL_DESCRIPTION, ReadSkillTool } from './read-skill.tool';

const ListTools = FlowHooksOf('tools:list-tools');
const FilterTools = FlowHooksOf('tools:filter');

export class ReadSkillListingHooks {
  constructor(private readonly scope: ScopeEntry) {}

  /** The last step before the list is written: what a plugin's hooks left out of it stays out. */
  @ListTools.Will('parseTools')
  async describeForCaller(flowCtx: FlowCtxOf<'tools:list-tools'>): Promise<void> {
    const { resolvedTools, authInfo } = flowCtx.state;
    const listed = resolvedTools?.find(({ tool }) => isReadSkillTool(tool));
    if (!resolvedTools || !listed) return;

    const callerCtx = (flowCtx.rawInput as { ctx?: object } | undefined)?.ctx;
    const description = await this.descriptionFor({ ...callerCtx, authInfo });
    if (description === undefined) {
      flowCtx.state.set(
        'resolvedTools',
        resolvedTools.filter((item) => item !== listed),
      );
      return;
    }
    // A view of the tool for this list alone: the tool's own metadata is shared by every caller
    const described: ToolEntry = Object.create(listed.tool, {
      metadata: { value: { ...listed.tool.metadata, description }, enumerable: true },
    });
    flowCtx.state.set(
      'resolvedTools',
      resolvedTools.map((item) => (item === listed ? { ...item, tool: described } : item)),
    );
  }

  /** The same for the surfaces that name tools without `tools/list`, such as CodeCall's search. */
  @FilterTools.Did('filterTools')
  async hideWithoutSkills(flowCtx: FlowCtxOf<'tools:filter'>): Promise<void> {
    const { tools } = flowCtx.state;
    if (!tools?.some(isReadSkillTool)) return;
    const authInfo = this.scope.providers.get(FrontMcpContextStorage).getStore()?.authInfo;
    const skills = await this.skillsFor({ authInfo, surface: getCallSurface() });
    if (skills.length > 0) return;
    flowCtx.state.set(
      'tools',
      tools.filter((tool) => !isReadSkillTool(tool)),
    );
  }

  /** The tool's description with this caller's skills; undefined when it may see none. */
  private async descriptionFor(reader: SkillReader): Promise<string | undefined> {
    const skills = await this.skillsFor(reader);
    if (skills.length === 0) return undefined;
    // A plugin that serves the skills through tools of its own already lists them there
    const pointers = findSkillCatalogSource(this.scope)?.pointers;
    const catalog = pointers
      ? buildCompactSkillsLine(this.scope.skills, { skills, pointers })
      : catalogOf(skills, READ_SKILL_POINTERS, (skill) => skill.getSkillPath());
    return `${READ_SKILL_DESCRIPTION}\n\n${catalog}`;
  }

  /** This caller's skills; none when they can't be told, so a failing filter names no skill and lists the other tools. */
  private async skillsFor(reader: SkillReader) {
    try {
      return await skillsListedTo(this.scope, reader);
    } catch (error) {
      this.scope.logger.warn('read_skill is not listed: the skills of the caller could not be told', {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }
}

function isReadSkillTool(tool: ToolEntry): boolean {
  return tool.record?.provide === ReadSkillTool;
}
