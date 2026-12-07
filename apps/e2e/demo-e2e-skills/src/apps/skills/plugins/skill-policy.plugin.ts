import { FlowHooksOf, Plugin, PublicMcpError, type FlowCtxOf } from '@frontmcp/sdk';

const GetSkillHook = FlowHooksOf('skills:get');

/** Refuses skills/get for review-pr from a hook on the `skills:get` flow. */
@Plugin({ name: 'skill-policy' })
export class SkillPolicyPlugin {
  @GetSkillHook.Will('authorizeSkill')
  refuseReviewPr(flowCtx: FlowCtxOf<'skills:get'>) {
    if (flowCtx.state.uri === 'skill://review-pr/SKILL.md') {
      throw new PublicMcpError('The skill policy refuses review-pr', 'SKILL_POLICY_REFUSED', 403);
    }
  }
}
