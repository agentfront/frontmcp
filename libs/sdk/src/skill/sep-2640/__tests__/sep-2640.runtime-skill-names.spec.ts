/**
 * Every skill registered at runtime (a Skilled OpenAPI bundle's included) follows the Agent Skills name and
 * description rules, so its `skill://` path ends in its own name, as SEP-2640 requires. One that breaks them is
 * refused, and the skills already registered stay as they were.
 */
import 'reflect-metadata';

import { createTestFetchServer } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, Skill, type SkillContent } from '../../../common';
import { type Scope } from '../../../scope/scope.instance';
import { brokenAgentSkillRule, isAgentSkillName } from '../sep-2640.skill-name';

@Skill({ name: 'orders', description: 'Declared at startup', instructions: 'Manage orders.' })
class OrdersSkill {}

@App({ id: 'desk', name: 'Desk', skills: [OrdersSkill] })
class DeskApp {}

const content = (id: string, name: string, description = `${name} skill`): SkillContent => ({
  id,
  name,
  description,
  instructions: `Use ${name}.`,
  tools: [],
});

describe('skills registered at runtime', () => {
  let scope: Scope;

  beforeAll(async () => {
    const server = await createTestFetchServer({ info: { name: 'runtime-names', version: '1.0.0' }, apps: [DeskApp] });
    scope = server.instance.getScopes()[0] as Scope;
  });

  afterAll(async () => {
    await scope.dispose();
  });

  it.each([
    ['Pet_Catalog', 'Pet catalog', 'Pet catalog skill', 'name "Pet catalog" breaks the Agent Skills rules'],
    ['blank', 'blank', '   ', 'skill "blank" has no description'],
    ['wordy', 'wordy', 'w'.repeat(1025), 'description of skill "wordy" is over 1024 characters'],
  ])('refuses %s, whose %s breaks the rules', async (id, name, description, reason) => {
    await expect(scope.skills.registerSkillContent(content(id, name, description))).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
      message: expect.stringContaining(reason),
    });
    expect(scope.skills.findByName(name)).toBeUndefined();
  });

  it('registers a skill whose name and description follow the rules, at the path its name gives', async () => {
    await scope.skills.registerSkillContent(content('late-skill', 'late-skill'));

    expect(scope.skills.findByName('late-skill')?.getSkillPath()).toBe('late-skill');
  });
});

describe('Agent Skills names', () => {
  it.each([
    ['invoices', true],
    ['pet-catalog', true],
    ['Pet catalog', false],
    ['double--hyphen', false],
    ['-leading', false],
    ['a'.repeat(65), false],
  ])('%s follows the rules: %s', (name, valid) => {
    expect(isAgentSkillName(name)).toBe(valid);
  });

  it('names no broken rule for a valid name and description', () => {
    expect(brokenAgentSkillRule({ name: 'invoices', description: 'Send invoices' })).toBeUndefined();
  });
});
