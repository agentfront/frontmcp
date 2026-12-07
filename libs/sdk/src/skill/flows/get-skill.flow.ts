import { internalZ as z } from '@frontmcp/lazy-zod';

import { Flow, FlowBase, FlowHooksOf, type FlowPlan, type FlowRunOptions, type SkillEntry } from '../../common';
import { InvalidInputError, PublicMcpError } from '../../errors';
import { SkillsGetRequestSchema, SkillsGetResultSchema } from '../../transport/mcp-handlers/skills-mcp.types';
import type { SkillsExtensionEntry } from '../sep-2640/sep-2640.skill-entry';
import { assertSkillCatalogLoaded } from '../skill-catalog-source';

const inputSchema = z.object({
  request: SkillsGetRequestSchema,
  ctx: z.unknown(),
});

const outputSchema = SkillsGetResultSchema;

const stateSchema = z.object({
  uri: z.string(),
  skill: z.any().optional(),
  entry: z.any().optional(),
});

const plan = {
  pre: ['parseInput', 'ensureSkillsLoaded'],
  execute: ['findSkill', 'authorizeSkill', 'buildEntry'],
  finalize: ['finalize'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'skills:get': FlowRunOptions<
      GetSkillFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'skills:get' as const;
const { Stage } = FlowHooksOf<'skills:get'>(name);

/**
 * `skills/get` (SEP-2640): one skill's entry by its `SKILL.md` URI, listed or hidden from discovery. A URI that serves
 * no skill the caller may see answers invalid params (-32602).
 */
@Flow({ name, plan, inputSchema, outputSchema, access: 'authorized' })
export default class GetSkillFlow extends FlowBase<typeof name> {
  logger = this.scopeLogger.child('GetSkillFlow');

  private get authInfo(): unknown {
    return (this.input.ctx as { authInfo?: unknown } | undefined)?.authInfo;
  }

  private notServed(): PublicMcpError {
    return new PublicMcpError(`No skill is served at ${this.state.required.uri}`, 'INVALID_PARAMS', 400);
  }

  @Stage('parseInput')
  async parseInput() {
    try {
      this.state.set({ uri: inputSchema.parse(this.rawInput).request.params.uri });
    } catch (error) {
      throw new InvalidInputError('Invalid Input', error instanceof z.ZodError ? error.issues : undefined);
    }
  }

  @Stage('ensureSkillsLoaded')
  async ensureSkillsLoaded() {
    await assertSkillCatalogLoaded(this.scope);
  }

  /** A registered skill by its URI, else an external provider's skill whose entry is served at that URI. */
  @Stage('findSkill')
  async findSkill() {
    const { uri } = this.state.required;
    const [{ canonicalUri, findSkillBySkillMdUri, providerSkillEntry }, { parseSkillUri }] = await Promise.all([
      import('../sep-2640/sep-2640.skill-entry.js'),
      import('../sep-2640/sep-2640.uri.js'),
    ]);
    const skill = this.scope.skills ? findSkillBySkillMdUri(this.scope, uri) : undefined;
    if (skill) {
      this.state.set({ skill });
      return;
    }
    const skillName = parseSkillUri(uri)?.skillName;
    const entry = skillName
      ? await providerSkillEntry(this.scope, skillName, this.authInfo, this.input.ctx ?? {})
      : undefined;
    if (!entry || canonicalUri(entry.uri) !== canonicalUri(uri)) throw this.notServed();
    this.state.set({ entry });
  }

  @Stage('authorizeSkill')
  async authorizeSkill() {
    const skill = this.state.skill as SkillEntry | undefined;
    if (!skill) return;
    const { isSkillShownTo } = await import('../sep-2640/sep-2640.skill-entry.js');
    if (!(await isSkillShownTo(this.scope, skill, this.authInfo, this.input.ctx ?? {}))) throw this.notServed();
  }

  @Stage('buildEntry')
  async buildEntry() {
    const skill = this.state.skill as SkillEntry | undefined;
    if (!skill) return;
    const { registeredSkillEntry } = await import('../sep-2640/sep-2640.skill-entry.js');
    const entry = await registeredSkillEntry(this.scope, skill, this.authInfo);
    if (!entry) throw this.notServed();
    this.state.set({ entry });
  }

  @Stage('finalize')
  async finalize() {
    this.respond({ skill: this.state.required.entry as SkillsExtensionEntry });
  }
}
