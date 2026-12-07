/**
 * skills/list, skills/get and resources/directory/read run through the `skills:list`, `skills:get` and
 * `resources:read-directory` flows, so a plugin's hooks observe them and can refuse a call.
 */
import 'reflect-metadata';

import { App, FlowHooksOf, LogLevel, Plugin, Skill, SkillContext, type FlowCtxOf } from '../../../common';
import { connect } from '../../../direct/connect';
import { PublicMcpError } from '../../../errors';

const observed: string[] = [];

const ListSkillsHook = FlowHooksOf('skills:list');
const GetSkillHook = FlowHooksOf('skills:get');
const ReadDirectoryHook = FlowHooksOf('resources:read-directory');

@Plugin({ name: 'skill-policy' })
class SkillPolicyPlugin {
  @ListSkillsHook.Did('authorizeSkills')
  listed(flowCtx: FlowCtxOf<'skills:list'>) {
    observed.push(`skills:list ${(flowCtx.state.visible ?? []).length}`);
  }

  @GetSkillHook.Will('authorizeSkill')
  refuseRunbook(flowCtx: FlowCtxOf<'skills:get'>) {
    observed.push(`skills:get ${flowCtx.state.uri}`);
    if (flowCtx.state.uri === 'skill://ops-runbook/SKILL.md') {
      throw new PublicMcpError('The skill policy refuses ops-runbook', 'SKILL_POLICY_REFUSED', 403);
    }
  }

  @ReadDirectoryHook.Did('readDirectory')
  read(flowCtx: FlowCtxOf<'resources:read-directory'>) {
    observed.push(`resources:read-directory ${(flowCtx.state.children ?? []).length}`);
  }
}

@Skill({ name: 'triage', description: 'Triage new tickets', instructions: 'Read the queue, then assign.' })
class TriageSkill extends SkillContext {}

@Skill({ name: 'ops-runbook', description: 'Restart a failed service', instructions: 'Restart it.' })
class OpsRunbookSkill extends SkillContext {}

@App({ id: 'desk', name: 'Desk', plugins: [SkillPolicyPlugin], skills: [TriageSkill, OpsRunbookSkill] })
class DeskApp {}

describe('the SEP-2640 skill flows', () => {
  let client: Awaited<ReturnType<typeof connect>>;

  beforeAll(async () => {
    client = await connect({
      info: { name: 'skill-flows', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterAll(async () => {
    await client.close();
  });

  beforeEach(() => {
    observed.length = 0;
  });

  it('runs the skills:list hooks', async () => {
    const listed = await client.listSkills();

    expect(listed.skills.map((skill) => skill.frontmatter['name'])).toEqual(['ops-runbook', 'triage']);
    expect(observed).toEqual(['skills:list 2']);
  });

  it('lets a skills:get hook observe a call and serve it', async () => {
    const entry = await client.getSkill('skill://triage/SKILL.md');

    expect(entry.uri).toBe('skill://triage/SKILL.md');
    expect(observed).toEqual(['skills:get skill://triage/SKILL.md']);
  });

  it('lets a skills:get hook refuse a call, answered through the error contract', async () => {
    const refusal = await client.getSkill('skill://ops-runbook/SKILL.md').then(
      () => undefined,
      (error: unknown) => error as { code?: number; message?: string; data?: Record<string, unknown> },
    );

    expect(observed).toEqual(['skills:get skill://ops-runbook/SKILL.md']);
    expect(refusal?.code).toBe(-32003);
    expect(refusal?.message).toContain('The skill policy refuses ops-runbook');
    expect(refusal?.data).toMatchObject({ code: 'SKILL_POLICY_REFUSED' });
  });

  it('runs the resources:read-directory hooks', async () => {
    const children = await client.readDirectory('skill://triage/');

    expect(children.map((child) => child.uri)).toContain('skill://triage/SKILL.md');
    expect(observed).toEqual([`resources:read-directory ${children.length}`]);
  });
});
