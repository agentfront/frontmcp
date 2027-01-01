// file: libs/sdk/src/skill/flows/filter-skills.flow.ts

import { internalZ as z } from '@frontmcp/lazy-zod';

import { Flow, FlowBase, FlowHooksOf, type FlowPlan, type FlowRunOptions, type SkillEntry } from '../../common';
import { InvalidInputError } from '../../errors';
import { listHookSlicesOf } from '../../hooks/own-app-slices';
import { unenforcedInSkill } from '../../plugin/enforced-metadata.check';
import { appOwnerIdOf } from '../../utils/lineage.utils';

// z.any() used because SkillEntry is a complex abstract class type
const skillsSchema = z.array(z.any() as z.ZodType<SkillEntry>);

const inputSchema = z.object({
  skills: skillsSchema,
  // The MCP handler context; the flow runs as that caller when no request context is active.
  ctx: z.unknown().optional(),
});

const outputSchema = z.object({
  skills: skillsSchema,
});

const stateSchema = z.object({
  skills: skillsSchema,
});

const plan = {
  pre: ['parseInput'],
  execute: ['filterSkills'],
  finalize: ['finalize'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'skills:filter': FlowRunOptions<
      FilterSkillsFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'skills:filter' as const;
const { Stage } = FlowHooksOf<'skills:filter'>(name);

/** The skills each server has said it leaves out, by the text that names the skill and the reason. */
const warnedOf = new WeakMap<object, Set<string>>();
const MAX_WARNINGS = 1000;

/**
 * Decides which of the given skills the current caller may discover or load.
 *
 * Every skill surface runs it before serving skills: MCP `frontmcp/skills/search`, `skills/list` and
 * `frontmcp/skills/load`, the SEP-2640 `skill://` resources and the HTTP `/skills` API. A skill the flow
 * drops is treated as absent there: left out of listings and not found when named.
 *
 * `filterSkills` is the extension point: hook it with `Will`/`Did`/`Around` and replace
 * `state.skills` with the skills the caller may see. A plugin installed on an app sees that app's
 * skills only, unless its hook says `appliesTo: 'all-apps'`. A skill that declares a field only a plugin enforces is
 * dropped when no plugin that does has a hook here for it.
 */
@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'public',
})
export default class FilterSkillsFlow extends FlowBase<typeof name> {
  /** Each app's hooks run on that app's skills only (BC2-042). */
  static override readonly listHookSlices = listHookSlicesOf(['skills'], (skill, scope) =>
    appOwnerIdOf(scope.skills.lineageOf?.(skill as SkillEntry) ?? [], (skill as SkillEntry).owner),
  );

  @Stage('parseInput')
  async parseInput() {
    const parsed = inputSchema.safeParse(this.rawInput);
    if (!parsed.success) {
      throw new InvalidInputError('Invalid Input', parsed.error.issues);
    }
    this.state.set('skills', parsed.data.skills);
  }

  @Stage('finalize')
  async finalize() {
    this.respond({ skills: this.state.required.skills.filter((skill) => this.isGateInstalled(skill)) });
  }

  /** Whether plugins of the server enforce the fields of the skill that only a plugin does, such as `featureFlag`. */
  private isGateInstalled(skill: SkillEntry): boolean {
    const problems = unenforcedInSkill(this.scope, skill);
    for (const problem of problems) this.warnOnce(problem);
    return problems.length === 0;
  }

  /** The skills are filtered for every request that serves some, so each reason is logged the first time only. */
  private warnOnce(problem: string): void {
    const given = warnedOf.get(this.scope) ?? new Set<string>();
    warnedOf.set(this.scope, given);
    if (given.size >= MAX_WARNINGS || given.has(problem)) return;
    given.add(problem);
    const isLast = given.size === MAX_WARNINGS ? ' (more skills are left out without a message)' : '';
    this.scopeLogger.warn(`skills:filter: not served: ${problem}, and no plugin here does${isLast}`);
  }
}
