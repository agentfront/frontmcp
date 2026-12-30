/**
 * The skills client lists, gets and reads a server's skills and checks each entry and file as the official SDK's
 * `SkillsClient` (`@modelcontextprotocol/client` 2.4.0) does; `DirectClient` serves it in process. Every entry
 * FrontMCP serves passes those checks: a `@Skill`, a `skillDir()` skill and a skill registered at runtime.
 */
import 'reflect-metadata';

import { tmpdir } from 'node:os';

import { joinPath, mkdir, mkdtemp, writeFile } from '@frontmcp/utils';

import { createTestFetchServer, rpc20260728 } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, LogLevel, Plugin, ScopeEntry, Skill, Tool, ToolContext } from '../../common';
import { connect, type DirectClient } from '../../direct';
import type { SkillsExtensionEntry } from '../../skill/sep-2640/sep-2640.skill-entry';
import { skillDir } from '../../skill/skill-directory-loader';
import { skillEntryProblems, SkillsExtensionClient, SkillVerificationError } from '../skills-client';

@Skill({ name: 'review-pr', description: 'Review a pull request', instructions: 'Read the diff.', license: 'MIT' })
class ReviewPrSkill {}

@Skill({ name: 'secret-helper', description: 'Hidden', instructions: 'Hidden steps.', hideFromDiscovery: true })
class SecretHelperSkill {}

/** Registers a skill whose name breaks the Agent Skills rules, as a Skilled OpenAPI bundle does. */
@Tool({ name: 'add_bundle_skill', inputSchema: {} })
class AddBundleSkillTool extends ToolContext {
  async execute() {
    await this.get(ScopeEntry).skills.registerSkillContent({
      id: 'pet_catalog',
      name: 'Pet catalog',
      description: 'Browse pets',
      instructions: 'Use listPets.',
      tools: [],
    });
    return { added: true };
  }
}

@Plugin({ name: 'bundle', dynamicSkills: true, tools: [AddBundleSkillTool] })
class BundlePlugin {}

// A .png is served as a base64 blob whatever its bytes are
const LOGO = 'logo bytes';

async function writeDeploySkill(): Promise<string> {
  const dir = joinPath(await mkdtemp(joinPath(tmpdir(), 'skills-client-')), 'deploy-app');
  await mkdir(joinPath(dir, 'references'), { recursive: true });
  await mkdir(joinPath(dir, 'assets'), { recursive: true });
  await writeFile(joinPath(dir, 'SKILL.md'), '---\nname: deploy-app\ndescription: Deploy the app\n---\n\nDeploy it.');
  await writeFile(joinPath(dir, 'references', 'rollback.md'), '---\nname: rollback\n---\n\n# Rollback');
  await writeFile(joinPath(dir, 'assets', 'logo.png'), LOGO);
  return dir;
}

async function config() {
  @App({
    id: 'desk',
    name: 'Desk',
    skills: [ReviewPrSkill, SecretHelperSkill, await skillDir(await writeDeploySkill())],
    plugins: [BundlePlugin],
  })
  class DeskApp {}
  return { info: { name: 'skills-client', version: '1.0.0' }, apps: [DeskApp] };
}

describe('DirectClient skills', () => {
  let client: DirectClient;

  beforeAll(async () => {
    client = await connect({ logging: { level: LogLevel.Off }, ...(await config()) });
    await client.callTool('add_bundle_skill', {});
  });

  afterAll(async () => {
    await client.close();
  });

  const entries = async () => (await client.listSkills()).skills as SkillsExtensionEntry[];

  it('lists entries that pass the official SDK checks, beside the fields they had before', async () => {
    const listed = await client.listSkills();

    expect(listed.skills.map((skill) => skill.uri).sort()).toEqual([
      'skill://deploy-app/SKILL.md',
      'skill://pet-catalog/SKILL.md',
      'skill://review-pr/SKILL.md',
    ]);
    expect(listed).toMatchObject({ total: 3, hasMore: false });
    for (const skill of listed.skills)
      expect({ uri: skill.uri, problems: skillEntryProblems(skill) }).toEqual({ uri: skill.uri, problems: [] });
  });

  it('reads and checks every file of every skill: a @Skill, a skillDir() skill and a runtime skill', async () => {
    for (const skill of await entries()) {
      for (const file of skill.resources as Array<{ uri: string }>) {
        const read = await client.readSkill(skill, file.uri);
        expect(read).toMatchObject({ uri: file.uri, verified: true });
      }
      expect((await client.readSkill(skill)).frontmatter).toEqual(skill.frontmatter);
    }
  });

  it('reads a file by its path relative to the skill directory', async () => {
    const deploy = (await entries()).find(
      (skill) => skill.uri === 'skill://deploy-app/SKILL.md',
    ) as SkillsExtensionEntry;

    expect((await client.readSkill(deploy, 'assets/logo.png')).bytes).toEqual(new TextEncoder().encode(LOGO));
    await expect(client.readSkill(deploy, 'missing.md')).rejects.toMatchObject({ reason: 'unlisted' });
  });

  it('gets a skill hidden from discovery, and reads it checked', async () => {
    const skill = await client.getSkill('skill://secret-helper/SKILL.md');

    expect(skillEntryProblems(skill)).toEqual([]);
    expect((await client.readSkill(skill)).body).toContain('Hidden steps.');
  });

  it('reads a skill directory', async () => {
    expect((await client.readDirectory('skill://deploy-app')).map((child) => child.name)).toEqual([
      'SKILL.md',
      'assets',
      'references',
    ]);
  });

  it('pages listSkills with a cursor, as it pages with offset and limit', async () => {
    const first = await client.listSkills({ limit: 2 });
    const second = await client.listSkills({ cursor: first.nextCursor });

    expect([...first.skills, ...second.skills].map((skill) => skill.id)).toEqual(
      (await client.listSkills()).skills.map((skill) => skill.id),
    );
  });
});

describe('SEP-2640 entries under protocol 2026-07-28', () => {
  it('pass the official SDK checks and carry the caching fields', async () => {
    const server = await createTestFetchServer(await config());
    for (const [method, params] of [
      ['skills/list', {}],
      ['skills/get', { uri: 'skill://deploy-app/SKILL.md' }],
    ] as const) {
      const { message } = await rpc20260728(server.handler, method, params);
      const result = message.result as { skills?: unknown[]; skill?: unknown; ttlMs: number; cacheScope: string };
      for (const skill of result.skills ?? [result.skill]) expect(skillEntryProblems(skill)).toEqual([]);
      expect(Number.isInteger(result.ttlMs)).toBe(true);
      expect(['public', 'private']).toContain(result.cacheScope);
    }
  });
});

describe('SkillsExtensionClient checks', () => {
  const SKILL_MD = '---\nname: notes\ndescription: Notes\n---\n\nTake notes.\n';
  const DIGEST = 'sha256:' + 'a'.repeat(64);

  function clientServing(text: string, entry?: Partial<SkillsExtensionEntry>) {
    const skill: SkillsExtensionEntry = {
      uri: 'skill://notes/SKILL.md',
      frontmatter: { name: 'notes', description: 'Notes' },
      resources: 'dynamic',
      ...entry,
    };
    const client = new SkillsExtensionClient({
      request: async (method, params) => {
        if (method === 'resources/read') return { contents: [{ uri: params['uri'], text }] };
        if (method === 'skills/get') return { skill };
        return { skills: [skill] };
      },
    });
    return { client, skill };
  }

  it('refuses a file whose size or digest differs from the entry', async () => {
    const sized = clientServing(SKILL_MD, { resources: [{ uri: 'skill://notes/SKILL.md', digest: DIGEST, size: 1 }] });
    const digested = clientServing(SKILL_MD, {
      resources: [{ uri: 'skill://notes/SKILL.md', digest: DIGEST, size: Buffer.byteLength(SKILL_MD) }],
    });

    await expect(sized.client.read(sized.skill)).rejects.toMatchObject({ reason: 'size' });
    await expect(digested.client.read(digested.skill)).rejects.toMatchObject({ reason: 'digest' });
  });

  it('refuses a SKILL.md whose frontmatter differs from the entry, even for a dynamic skill', async () => {
    const { client, skill } = clientServing(SKILL_MD.replace('description: Notes', 'description: Other'));

    const error = await client.read(skill).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SkillVerificationError);
    expect(error).toMatchObject({
      reason: 'frontmatter',
      problems: ['description: the entry has "Notes", SKILL.md has "Other"'],
    });
  });

  it('names each difference by its place in the frontmatter', async () => {
    const markdown = SKILL_MD.replace('---\n\n', 'tags: [a, b]\nowner: {team: desk}\n---\n\n');
    const { client, skill } = clientServing(markdown, {
      frontmatter: { name: 'notes', description: 'Notes', tags: ['a', 'c'], owner: { team: 'lab' }, level: 2 },
    });

    await expect(client.read(skill)).rejects.toMatchObject({
      problems: [
        'level: the entry has 2, SKILL.md has undefined',
        'owner.team: the entry has "lab", SKILL.md has "desk"',
        'tags[1]: the entry has "c", SKILL.md has "b"',
      ],
    });
  });

  it('reads only files inside the directory of a dynamic skill', async () => {
    const request = jest.fn();
    const client = new SkillsExtensionClient({ request });
    const skill: SkillsExtensionEntry = {
      uri: 'skill://team/demo/SKILL.md',
      frontmatter: { name: 'demo', description: 'Demo' },
      resources: 'dynamic',
    };

    for (const ref of ['../other/notes.md', 'skill://team/demo-2/a.md', 'docs%2F..%2F..%2Fother/a.md']) {
      await expect(client.read(skill, ref)).rejects.toThrow('is not a file of the skill skill://team/demo/SKILL.md');
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('reads a dynamic skill unverified', async () => {
    const { client, skill } = clientServing(SKILL_MD);

    await expect(client.read(skill)).resolves.toMatchObject({
      verified: false,
      body: expect.stringContaining('Take notes.'),
    });
  });

  it('refuses invalid entries from skills/list and skills/get', async () => {
    const { client } = clientServing(SKILL_MD, { frontmatter: { name: 'Notes', description: 'Notes' } });

    await expect(client.list()).rejects.toMatchObject({ reason: 'entry' });
    await expect(client.get('skill://notes/SKILL.md')).rejects.toMatchObject({ reason: 'entry' });
  });
});

describe('SkillsExtensionClient paging', () => {
  const pagesOf = (cursorAfter: (cursor: unknown) => string | undefined) =>
    new SkillsExtensionClient({
      request: async (method, params) => {
        const nextCursor = cursorAfter(params['cursor']);
        const page = method === 'skills/list' ? { skills: [] } : { resources: [] };
        return nextCursor === undefined ? page : { ...page, nextCursor };
      },
    });

  it('refuses a cursor the server repeats, in a listing and in a directory read', async () => {
    const client = pagesOf(() => 'same');

    await expect(client.list()).rejects.toThrow('skills/list returned the cursor "same" twice');
    await expect(client.readDirectory('skill://notes')).rejects.toThrow(
      'resources/directory/read returned the cursor "same" twice',
    );
  });

  it('refuses a listing that does not end within 1000 pages', async () => {
    const client = pagesOf((cursor) => String(Number(cursor ?? 0) + 1));

    await expect(client.list()).rejects.toThrow('skills/list returned more than 1000 pages');
  });

  it('reports an entry that is not an object as an invalid entry', async () => {
    const client = new SkillsExtensionClient({ request: async () => ({ skills: [null] }) });

    await expect(client.list()).rejects.toMatchObject({ reason: 'entry', problems: ['#0 : the entry has no uri'] });
  });
});

describe('skillEntryProblems', () => {
  const file = (uri: string) => ({ uri, digest: 'sha256:' + 'b'.repeat(64), size: 1 });
  const entry = (overrides: Record<string, unknown> = {}) => ({
    uri: 'skill://acme/notes/SKILL.md',
    frontmatter: { name: 'notes', description: 'Notes' },
    resources: [file('skill://acme/notes/SKILL.md'), file('skill://acme/notes/references/a.md')],
    ...overrides,
  });

  it('accepts a valid entry, with a nested path', () => {
    expect(skillEntryProblems(entry())).toEqual([]);
  });

  it.each([
    ['a name that breaks the rules', { frontmatter: { name: 'Notes', description: 'Notes' } }, 'must be 1-64'],
    ['a name other than its directory', { frontmatter: { name: 'other', description: 'Notes' } }, 'must match'],
    ['a long description', { frontmatter: { name: 'notes', description: 'x'.repeat(1025) } }, '1-1024'],
    ['non-string metadata', { frontmatter: { name: 'notes', description: 'N', metadata: { a: 1 } } }, 'metadata'],
    ['no SKILL.md in its files', { resources: [file('skill://acme/notes/a.md')] }, 'must include'],
    [
      'a file outside the skill',
      { resources: [file('skill://acme/notes/SKILL.md'), file('skill://acme/x.md')] },
      'outside',
    ],
    [
      'a file listed twice',
      { resources: [file('skill://acme/notes/SKILL.md'), file('skill://acme/notes/SKILL.md')] },
      'more than once',
    ],
    ['a uri that is not a SKILL.md', { uri: 'skill://acme/notes/README.md' }, 'must end in /SKILL.md'],
  ])('refuses %s', (_case, overrides, problem) => {
    expect(skillEntryProblems(entry(overrides)).join('; ')).toContain(problem);
  });
});
