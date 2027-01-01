// file: plugins/plugin-skilled-openapi/src/tools/load-skill.tool.ts

import { InternalMcpError, PublicMcpError, ScopeEntry, Tool, ToolContext } from '@frontmcp/sdk';
import { BundleStore } from '@frontmcp/skill-bundles';

import { SkillReadAudit } from '../audit/skill-read-audit';
import { needsConfirmation } from '../executor/action-confirmation';
import { HiddenOpRegistry } from '../registry/hidden-op.registry';
import { AuthorityGuard } from '../security/authority-guard';
import { SkillVisibility } from '../security/skill-visibility';
import { SkilledOpenApiConfig } from '../skilled-openapi.symbols';
import { BundleSyncService } from '../sync/bundle-sync.service';
import {
  loadSkillDescription,
  loadSkillInputSchema,
  loadSkillOutputSchema,
  MAX_ANSWER_LENGTH,
  type LoadSkillInput,
  type LoadSkillOutput,
  type LoadSkillResult,
} from './load-skill.schema';

/** The action as `load_skill` shows it: marked when the `confirm` option makes it ask the user before its request. */
function withConfirmationMarker<Action extends { actionId: string }>(
  action: Action,
  config: SkilledOpenApiConfig,
  hiddenOps: HiddenOpRegistry,
): Action & { asksForConfirmation?: true } {
  const listings = hiddenOps.listingsOf(action.actionId);
  return listings && needsConfirmation(config.confirm, listings) ? { ...action, asksForConfirmation: true } : action;
}

@Tool({
  name: 'load_skill',
  description: loadSkillDescription,
  inputSchema: loadSkillInputSchema,
  outputSchema: loadSkillOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: false,
  },
})
export default class LoadSkillTool extends ToolContext {
  async execute(input: LoadSkillInput): Promise<LoadSkillOutput> {
    if ((input.skillId === undefined) === (input.skillIds === undefined)) {
      throw new PublicMcpError('Pass either skillId or skillIds', 'INVALID_PARAMS', 400);
    }
    // Await the first bundle apply so the skill registry is populated (stateless
    // workers have no background loop to finish a deferred sync).
    await this.get(BundleSyncService).ensureLoaded();
    const scope = this.get(ScopeEntry);
    const skillRegistry = scope.skills;
    if (!skillRegistry) {
      // Misconfigured scope — should be impossible at runtime; surface as
      // an internal error so the JSON-RPC envelope carries a 500 / opaque
      // message instead of leaking implementation details.
      throw new InternalMcpError('SkillRegistry is not available on the active scope', 'SKILL_REGISTRY_UNAVAILABLE');
    }

    // The skill's own rules (bundle `requiredAuthorities`, `@Skill` authorities, the
    // `skills:filter` flow) decide whether the caller may read it at all, and each
    // action's rules whether it is listed.
    const config = this.get(SkilledOpenApiConfig);
    const visibility = new SkillVisibility({
      scope,
      guard: this.get(AuthorityGuard),
      bundle: this.get(BundleStore).current(),
      unprotectedOps: config.unprotectedOps,
      authInfo: this.authInfo,
    });
    const hiddenOps = this.get(HiddenOpRegistry);
    const audit = SkillReadAudit.of(this, this.logger);

    const load = async (skillId: string): Promise<LoadSkillResult> => {
      // Caller-visible: skill id was not registered, or the caller may not see it
      // (the same answer, so a refused skill's existence isn't revealed). Map to a
      // 404 with a stable code so MCP clients can branch on it.
      const notFound = () => new PublicMcpError(`Skill "${skillId}" not found`, 'SKILL_NOT_FOUND', 404);
      const result = await skillRegistry.loadSkill(skillId);
      if (!result) throw notFound();
      const skill = result.skill;
      if (!(await visibility.isVisible(skillId)) || !(await visibility.isVisible(skill.id))) throw notFound();
      const actions = skill.actions ? await visibility.visibleActions(skill.id, skill.actions, hiddenOps) : undefined;
      return {
        skill: {
          id: skill.id,
          name: skill.name,
          description: skill.description,
          instructions: skill.instructions,
          ...(skill.bundleVersion !== undefined && { bundleVersion: skill.bundleVersion }),
          ...(actions ? { actions: actions.map((action) => withConfirmationMarker(action, config, hiddenOps)) } : {}),
        },
        isComplete: result.isComplete,
        ...(result.warning !== undefined && { warning: result.warning }),
      };
    };

    // Audited once the whole answer is ready: a call that fails on one skill records none
    const audited = (results: LoadSkillResult[]) => {
      for (const { skill } of results) audit?.load(input, skill.id, skill.bundleVersion);
    };

    let charactersLeft = MAX_ANSWER_LENGTH;
    /** Counts a skill of the answer, before the next one is loaded. */
    const counted = (result: LoadSkillResult): LoadSkillResult => {
      charactersLeft -= JSON.stringify(result).length;
      if (charactersLeft >= 0) return result;
      const advice = input.skillId === undefined ? ' Load fewer skills in one call.' : '';
      throw new PublicMcpError(
        `The answer has more than ${MAX_ANSWER_LENGTH} characters with skill "${result.skill.id}".${advice}`,
        'SKILL_TOO_LARGE',
        413,
      );
    };

    if (input.skillId !== undefined) {
      const result = counted(await load(input.skillId));
      audited([result]);
      return result;
    }

    // Each skill once, in the order asked for; a name and its id are the same skill.
    const skills: LoadSkillResult[] = [];
    const loaded = new Set<string>();
    for (const skillId of input.skillIds ?? []) {
      const result = await load(skillId);
      if (loaded.has(result.skill.id)) continue;
      loaded.add(result.skill.id);
      skills.push(counted(result));
    }
    audited(skills);
    return { skills };
  }
}
