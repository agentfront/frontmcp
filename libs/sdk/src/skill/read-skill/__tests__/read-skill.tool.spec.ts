/**
 * What `read_skill` (`skillsConfig.tool`) answers: a skill's file as `resources/read` gives it to the caller, and one
 * refusal for a skill that does not exist and one the caller may not read. The same without `skill://` resources.
 */
import 'reflect-metadata';

import { joinPath } from '@frontmcp/utils';

import { App, Skill, Tool, ToolContext, type FrontMcpConfigInput, type SkillType } from '../../../common';
import { skillDir } from '../../skill-directory-loader';
import {
  ARCHIVE,
  callerAuth,
  OUTSIDE_TEXT,
  OVEN_MD,
  PNG,
  SKILL_MD,
  SkillReaderServer,
  writeCroissantsFolder,
  type SkillReaderClient,
} from './read-skill.fixtures';

const ADMINS = { roles: { any: ['admin'] } };

@Skill({ name: 'price-list', description: 'What a cake costs us', instructions: 'Flour: 1.', authorities: ADMINS })
class PriceListSkill {}

@Skill({ name: 'night-shift', description: 'For the night shift', instructions: 'Lock up.', hideFromDiscovery: true })
class NightShiftSkill {}

@Skill({
  name: 'refunds',
  description: 'Refund rules',
  instructions: 'Read references/limits.md.',
  skillPath: ['acme', 'billing', 'refunds'],
})
class RefundsSkill {}

/** Passes its input on to `read_skill`, as a tool that composes with it would. */
@Tool({ name: 'pass_on', inputSchema: {} })
class PassOnTool extends ToolContext {
  async execute() {
    return this.callTool('read_skill', { name: 'price-list' });
  }
}

const bakeryConfig = async (skillsConfig: FrontMcpConfigInput['skillsConfig']): Promise<FrontMcpConfigInput> => {
  const croissants: SkillType = await skillDir(await writeCroissantsFolder());

  const references = joinPath(await writeCroissantsFolder(), 'references');

  @Skill({
    name: 'agent-notes',
    description: 'For agents',
    instructions: 'Hi.',
    availableWhen: { surface: ['agent'] },
    resources: { references },
  })
  class AgentNotesSkill {}

  @App({
    id: 'bakery',
    name: 'Bakery',
    skills: [croissants, PriceListSkill, NightShiftSkill, RefundsSkill, AgentNotesSkill],
    tools: [PassOnTool],
  })
  class BakeryApp {}
  return {
    info: { name: 'bakery', version: '1.0.0' },
    apps: [BakeryApp],
    authorities: { claimsMapping: { roles: 'roles' } },
    skillsConfig,
  };
};

describe.each([
  ['with skill:// resources', { tool: true }],
  ['with mcpResources: false', { tool: true, mcpResources: false }],
])('read_skill %s', (_label, skillsConfig) => {
  let server: SkillReaderServer;
  let baker: SkillReaderClient;
  let admin: SkillReaderClient;

  beforeAll(async () => {
    server = await SkillReaderServer.start(await bakeryConfig(skillsConfig));
    baker = await server.connect(callerAuth('baker', { roles: ['baker'] }));
    admin = await server.connect(callerAuth('owner', { roles: ['admin'] }));
  });

  afterAll(() => server.stop());

  it("answers a skill's SKILL.md, and the files it links to", async () => {
    expect(await baker.read('bake-croissants')).toBe(SKILL_MD);
    expect(await baker.read('bake-croissants', 'SKILL.md')).toBe(SKILL_MD);
    expect(await baker.read('bake-croissants', 'references/oven.md')).toBe(OVEN_MD);
    expect(await baker.read('bake-croissants', './references/oven.md')).toBe(OVEN_MD);
    expect(await baker.read('bake-croissants', 'references/day%20old.md')).toBe('Make almond croissants.');
    expect(await baker.read('bake-croissants', 'references/day old.md')).toBe('Make almond croissants.');
  });

  it('answers an image as an image, and says what another binary file is', async () => {
    const image = await baker.call('read_skill', { name: 'bake-croissants', file: 'assets/shape.png' });
    const archive = await baker.call('read_skill', { name: 'bake-croissants', file: 'assets/labels.zip' });

    expect(image.content).toEqual([{ type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' }]);
    expect(archive.content).toEqual([
      {
        type: 'text',
        text:
          '[binary content omitted: skill://bake-croissants/assets/labels.zip ' +
          `(application/octet-stream, ${ARCHIVE.length} bytes)]`,
      },
    ]);
  });

  it('names the files of the skill when the file does not exist', async () => {
    const answer = await baker.call('read_skill', { name: 'bake-croissants', file: 'references/ovens.md' });

    expect(answer).toMatchObject({ isError: true, _meta: { code: 'SKILL_FILE_NOT_FOUND' } });
    expect(answer.content[0].text).toBe(
      'The skill "bake-croissants" has no file "references/ovens.md". It has: SKILL.md, assets/labels.zip, ' +
        'assets/shape.png, references/day old.md, references/oven.md.',
    );
  });

  it('refuses a skill the caller may not read as one that does not exist, naming only skills it may see', async () => {
    const [forbidden, unknown] = await Promise.all(
      ['price-list', 'price-lisp'].map((name) => baker.call('read_skill', { name })),
    );
    const textOfUnknown = unknown.content[0].text;

    expect(forbidden).toMatchObject({ isError: true, _meta: { code: 'SKILL_NOT_FOUND' } });
    expect(forbidden.content[0].text).toBe(textOfUnknown?.replace('price-lisp', 'price-list'));
    expect(textOfUnknown).toBe(
      'No skill is named "price-lisp". The skills you can read: bake-croissants, acme/billing/refunds.',
    );
    expect(await baker.read('price-list', 'references/oven.md')).toBe(forbidden.content[0].text);
    expect(await admin.read('price-list')).toContain('Flour: 1.');
  });

  it('reads a hidden skill by its name, as resources/read does, and never names it', async () => {
    expect(await baker.read('night-shift')).toContain('Lock up.');
    expect(await baker.read('nobody')).not.toContain('night-shift');
  });

  it('refuses a skill of another surface', async () => {
    expect(await baker.read('agent-notes')).toContain('No skill is named "agent-notes".');
    expect(await baker.read('agent-notes', 'references/oven.md')).toContain('No skill is named "agent-notes".');
  });

  it('reads a skill by its nested path', async () => {
    expect(await baker.read('acme/billing/refunds')).toContain('Read references/limits.md.');
  });

  it.each([
    '../outside/secret.md',
    'references/../../outside/secret.md',
    '%2e%2e/outside/secret.md',
    '%252e%252e/outside/secret.md',
    '..%2foutside%2fsecret.md',
    '..\\outside\\secret.md',
    '/etc/hosts',
    'file:///etc/hosts',
    'references/linked.md',
    'references/linked-folder/secret.md',
    'references',
    'references/',
    '.',
    '/',
    '__proto__',
    'constructor',
    'references/oven.md\u0000.png',
    'references/oven.md\n',
    `references/${'x'.repeat(1000)}`,
    '%',
    '../price-list/SKILL.md',
    'x/price-list/SKILL.md',
    'x/night-shift/SKILL.md',
    'x/price-list/SKILL%2Emd',
    'x/price-list/SKILL.md/',
    'x/acme%2Fbilling%2Frefunds/SKILL.md',
    './../outside/secret.md',
    'x/acme/billing/refunds/SKILL.md',
    'references/skill.md',
  ])('serves nothing for the file %j', async (file) => {
    const answer = await baker.call('read_skill', { name: 'bake-croissants', file });

    expect(answer).toMatchObject({ isError: true, _meta: { code: 'SKILL_FILE_NOT_FOUND' } });
    const text = answer.content[0].text ?? '';
    expect(text).not.toContain(OUTSIDE_TEXT);
    expect(text).not.toMatch(/Read references\/limits\.md\.|Lock up\./);
  });

  it.each(['__proto__', 'constructor', '../bake-croissantz', '/', '%2e%2e', 'bake-croissants/../price-list', '*'])(
    'serves no skill named %j',
    async (name) => {
      const answer = await baker.call('read_skill', { name });

      expect(answer).toMatchObject({ isError: true, _meta: { code: 'SKILL_NOT_FOUND' } });
    },
  );

  it('refuses a name or a file that is too long before it is looked up', async () => {
    const long = 'x'.repeat(5000);

    for (const args of [{ name: long }, { name: 'bake-croissants', file: long }]) {
      expect(await baker.call('read_skill', args)).toMatchObject({ isError: true, _meta: { code: 'INVALID_INPUT' } });
    }
  });

  it('refuses to run as a task', async () => {
    await expect(baker.call('read_skill', { name: 'bake-croissants' }, { task: {} })).rejects.toThrow('-32601');
  });

  it("judges the caller of the tool that calls it, not the tool's code", async () => {
    const refused = await baker.call('pass_on', {});

    expect(JSON.stringify(refused)).toContain('No skill is named');
    expect(JSON.stringify(refused)).not.toContain('Flour');
    expect(JSON.stringify(await admin.call('pass_on', {}))).toContain('Flour: 1.');
  });

  it('follows a skill whose rule changes between the list and the read', async () => {
    const { skills } = server.scope;
    const content = { id: 'yeast', name: 'yeast', description: 'Yeast', instructions: 'Feed it.', tools: [] };
    await skills.registerSkillContent(content);
    expect((await baker.readSkillTool())?.description).toContain('yeast');
    expect(await baker.read('yeast')).toContain('Feed it.');

    const [yeast] = skills.getSkills(true).filter((skill) => skill.name === 'yeast');
    Object.assign(yeast.metadata, { authorities: ADMINS });

    expect(await baker.read('yeast')).toContain('No skill is named "yeast".');
    expect(await admin.read('yeast')).toContain('Feed it.');
    await skills.unregisterSkill('yeast');
  });
});
