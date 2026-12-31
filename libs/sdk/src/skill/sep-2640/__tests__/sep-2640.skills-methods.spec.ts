/**
 * `skills/list` and `skills/get` answer SEP-2640 entries: each skill's `SKILL.md` URI, its frontmatter
 * verbatim, and every file it serves with the digest and size of the bytes `resources/read` returns.
 * The fields `skills/list` answered before stay beside them.
 */
import 'reflect-metadata';

import { tmpdir } from 'node:os';

import { joinPath, mkdir, mkdtemp, sha256Hex, writeFile } from '@frontmcp/utils';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { RawSessionClient } from '../../../__test-utils__/helpers/raw-session-client';
import { App, FlowHooksOf, Plugin, Skill, type FrontMcpConfigInput } from '../../../common';
import { type Scope } from '../../../scope/scope.instance';
import { createInMemoryServer } from '../../../transport/in-memory-server';
import { encodeOffsetCursor } from '../../../transport/mcp-handlers/skills-cursor';
import { skillDir } from '../../skill-directory-loader';
import { readSkillFilesWith, skillFiles } from '../../skill-files';
import { parseSkillMdFrontmatter } from '../../skill-md-parser';

const SKILLS_EXTENSION_ID = 'io.modelcontextprotocol/skills';

@Skill({
  name: 'review-pr',
  description: 'Review a pull request',
  instructions: 'Read the diff, then comment.',
  tags: ['git'],
  priority: 2,
})
class ReviewPrSkill {}

@Skill({
  name: 'secret-helper',
  description: 'Hidden from discovery',
  instructions: 'Only for those who know its URI.',
  hideFromDiscovery: true,
})
class SecretHelperSkill {}

// A .png is served as a base64 blob whatever its bytes are
const PNG_CONTENT = 'not really a PNG';

/** A skill directory with a reference, a binary asset and a top-level file. */
async function writeDeploySkill(): Promise<string> {
  const dir = joinPath(await mkdtemp(joinPath(tmpdir(), 'skills-methods-')), 'deploy-app');
  await mkdir(joinPath(dir, 'references'), { recursive: true });
  await mkdir(joinPath(dir, 'assets'), { recursive: true });
  await writeFile(
    joinPath(dir, 'SKILL.md'),
    '---\nname: deploy-app\ndescription: Deploy the app\nlicense: MIT\n---\n\nDeploy it.',
  );
  await writeFile(
    joinPath(dir, 'references', 'rollback.md'),
    '---\nname: rollback\n---\n\n# Rollback\n\nUndo the deploy.',
  );
  await writeFile(joinPath(dir, 'assets', 'logo.png'), PNG_CONTENT);
  await writeFile(joinPath(dir, 'LICENSE'), 'MIT License');
  return dir;
}

type FileEntry = { uri: string; digest: string; size: number };
type Entry = Record<string, unknown> & { uri: string; frontmatter: Record<string, unknown>; resources: FileEntry[] };

async function configWith(extra: Partial<FrontMcpConfigInput> = {}): Promise<FrontMcpConfigInput> {
  @App({
    id: 'desk',
    name: 'Desk',
    skills: [ReviewPrSkill, SecretHelperSkill, await skillDir(await writeDeploySkill())],
  })
  class DeskApp {}
  return { info: { name: 'skills-methods', version: '1.0.0' }, apps: [DeskApp], ...extra };
}

function scopeOf(server: TestFetchServer): Scope {
  return server.instance.getScopes()[0] as Scope;
}

async function openSession(server: TestFetchServer) {
  const inMemory = await createInMemoryServer(scopeOf(server));
  const client = new RawSessionClient(inMemory.clientTransport);
  const initialized = await client.initialize();
  return { client, initialized, close: inMemory.close };
}

/** The bytes `resources/read` returns for a file, as a SEP-2640 host hashes them. */
async function readBytes(client: RawSessionClient, uri: string): Promise<{ bytes: Uint8Array; text?: string }> {
  const reply = await client.request('resources/read', { uri });
  const [content] = reply.result?.['contents'] as Array<{ text?: string; blob?: string }>;
  if (content.text !== undefined) return { bytes: new TextEncoder().encode(content.text), text: content.text };
  return { bytes: Buffer.from(content.blob ?? '', 'base64') };
}

describe('SEP-2640 skills/list and skills/get', () => {
  let server: TestFetchServer;
  let session: Awaited<ReturnType<typeof openSession>>;

  beforeAll(async () => {
    server = await createTestFetchServer(await configWith());
    session = await openSession(server);
  });

  afterAll(async () => {
    await session.close();
    await scopeOf(server).dispose();
  });

  async function listAll(): Promise<Entry[]> {
    const reply = await session.client.request('skills/list', {});
    return reply.result?.['skills'] as Entry[];
  }

  it('lists each discoverable skill as its SEP-2640 entry alone', async () => {
    const skills = await listAll();

    expect(skills.map((skill) => skill.uri).sort()).toEqual([
      'skill://deploy-app/SKILL.md',
      'skill://review-pr/SKILL.md',
    ]);
    const reviewPr = skills.find((skill) => skill.uri === 'skill://review-pr/SKILL.md');
    expect(reviewPr).toMatchObject({ frontmatter: { name: 'review-pr', description: 'Review a pull request' } });
    expect(Object.keys(reviewPr ?? {}).sort()).toEqual(['frontmatter', 'resources', 'uri']);
  });

  it('lists every file of a skill once, with the digest and size of the bytes resources/read returns', async () => {
    for (const skill of await listAll()) {
      expect(new Set(skill.resources.map((file) => file.uri)).size).toBe(skill.resources.length);
      expect(skill.resources.map((file) => file.uri)).toContain(skill.uri);
      for (const file of skill.resources) {
        const { bytes } = await readBytes(session.client, file.uri);
        expect({ uri: file.uri, digest: `sha256:${sha256Hex(bytes)}`, size: bytes.byteLength }).toEqual(file);
      }
    }
  });

  it("lists a skill directory's references, binary assets and top-level files", async () => {
    const deploy = (await listAll()).find((skill) => skill.uri === 'skill://deploy-app/SKILL.md');

    expect(deploy?.resources.map((file) => file.uri)).toEqual([
      'skill://deploy-app/SKILL.md',
      'skill://deploy-app/LICENSE',
      'skill://deploy-app/assets/logo.png',
      'skill://deploy-app/references/rollback.md',
    ]);
    expect(deploy?.resources.find((file) => file.uri.endsWith('logo.png'))?.size).toBe(Buffer.byteLength(PNG_CONTENT));
  });

  it('gives the frontmatter of the SKILL.md the caller reads, verbatim', async () => {
    for (const skill of await listAll()) {
      const { text } = await readBytes(session.client, skill.uri);
      expect(skill.frontmatter).toEqual(parseSkillMdFrontmatter(text ?? '').frontmatter);
    }
  });

  it('lists every skill on one page when they fit, with no nextCursor', async () => {
    const page = await session.client.request('skills/list', {});

    expect(page.result?.['skills']).toHaveLength(2);
    expect(page.result).not.toHaveProperty('nextCursor');
    expect(page.result).not.toHaveProperty('total');
  });

  it('starts a page where its cursor says', async () => {
    const all = await listAll();
    const fromSecond = await session.client.request('skills/list', { cursor: encodeOffsetCursor(1) });

    expect(fromSecond.result?.['skills']).toEqual(all.slice(1));
  });

  it('answers an invalid cursor with invalid params', async () => {
    const reply = await session.client.request('skills/list', { cursor: 'not-a-cursor' });

    expect(reply.error?.code).toBe(-32602);
  });

  it('gets a listed skill as its listing entry has it', async () => {
    const listed = (await listAll()).find((skill) => skill.uri === 'skill://deploy-app/SKILL.md');
    const reply = await session.client.request('skills/get', { uri: 'skill://deploy-app/SKILL.md' });

    expect(reply.result?.['skill']).toEqual(listed);
  });

  it('gets a skill hidden from discovery, whose files can be read', async () => {
    const reply = await session.client.request('skills/get', { uri: 'skill://secret-helper/SKILL.md' });
    const skill = reply.result?.['skill'] as Entry;
    const { bytes } = await readBytes(session.client, skill.uri);

    expect(skill.frontmatter).toEqual({ name: 'secret-helper', description: 'Hidden from discovery' });
    expect(skill.resources).toEqual([{ uri: skill.uri, digest: `sha256:${sha256Hex(bytes)}`, size: bytes.byteLength }]);
  });

  it('answers a URI that serves no skill with invalid params', async () => {
    for (const uri of ['skill://missing/SKILL.md', 'skill://deploy-app/LICENSE', 'not a uri']) {
      const reply = await session.client.request('skills/get', { uri });
      expect(reply.error?.code).toBe(-32602);
    }
  });

  it('declares the extension', () => {
    const capabilities = session.initialized.result?.['capabilities'] as { extensions?: Record<string, unknown> };

    expect(capabilities.extensions?.[SKILLS_EXTENSION_ID]).toBeDefined();
  });

  describe('under protocol 2026-07-28', () => {
    it.each([
      ['skills/list', {}],
      ['skills/get', { uri: 'skill://review-pr/SKILL.md' }],
    ])('%s carries ttlMs and a public cacheScope when nothing shapes it per caller', async (method, params) => {
      const { message } = await rpc20260728(server.handler, method, params);

      expect(message.error).toBeUndefined();
      expect(message.result).toMatchObject({ ttlMs: 60_000, cacheScope: 'public' });
    });

    it.each([
      ['skills/list', {}],
      ['skills/get', { uri: 'skill://review-pr/SKILL.md' }],
    ])('%s is private when a plugin filters skills for the caller', async (method, params) => {
      const FilterSkillsHook = FlowHooksOf('skills:filter');

      @Plugin({ name: 'per-caller-skills' })
      class PerCallerSkillsPlugin {
        @FilterSkillsHook.Did('filterSkills')
        filterSkills() {
          // a per-caller decision would go here
        }
      }

      const filtered = await createTestFetchServer(await configWith({ plugins: [PerCallerSkillsPlugin] }));
      const { message } = await rpc20260728(filtered.handler, method, params);

      expect(message.result?.['cacheScope']).toBe('private');
      await scopeOf(filtered).dispose();
    });

    it('answers an unknown skill with invalid params', async () => {
      const { message } = await rpc20260728(server.handler, 'skills/get', { uri: 'skill://missing/SKILL.md' });

      expect(message.error?.code).toBe(-32602);
    });
  });
});

describe('a server with skillsConfig.mcpResources: false', () => {
  let server: TestFetchServer;
  let session: Awaited<ReturnType<typeof openSession>>;

  beforeAll(async () => {
    server = await createTestFetchServer(await configWith({ skillsConfig: { mcpResources: false } }));
    session = await openSession(server);
  });

  afterAll(async () => {
    await session.close();
    await scopeOf(server).dispose();
  });

  it('does not declare the extension, whose skill:// resources it does not serve', () => {
    const capabilities = session.initialized.result?.['capabilities'] as Record<string, Record<string, unknown>>;

    expect(capabilities['extensions']?.[SKILLS_EXTENSION_ID]).toBeUndefined();
    expect(capabilities['experimental']?.[SKILLS_EXTENSION_ID]).toBeUndefined();
  });

  it('serves none of the extension methods', async () => {
    for (const [method, params] of [
      ['skills/list', {}],
      ['skills/get', { uri: 'skill://review-pr/SKILL.md' }],
      ['resources/directory/read', { uri: 'skill://review-pr' }],
    ] as const) {
      expect((await session.client.request(method, params)).error?.code).toBe(-32601);
    }
  });
});

describe('a skill whose files cannot be read', () => {
  afterEach(() => readSkillFilesWith());

  it('is left out of skills/list with a warning, and is an internal error of skills/get', async () => {
    const dir = joinPath(await mkdtemp(joinPath(tmpdir(), 'unreadable-')), 'locked-skill');
    await mkdir(joinPath(dir, 'assets'), { recursive: true });
    await writeFile(joinPath(dir, 'SKILL.md'), '---\nname: locked-skill\ndescription: One bad file\n---\n\nBody.');
    await writeFile(joinPath(dir, 'assets', 'locked.txt'), 'secret');

    @App({ id: 'desk', name: 'Desk', skills: [ReviewPrSkill, await skillDir(dir)] })
    class DeskApp {}
    const server = await createTestFetchServer({ info: { name: 'locked-skill', version: '1.0.0' }, apps: [DeskApp] });
    const session = await openSession(server);
    const warn = jest.spyOn(scopeOf(server).logger, 'warn');
    const disk = skillFiles;
    readSkillFilesWith({
      ...disk,
      readFileBuffer: async (path) => {
        if (path.endsWith('locked.txt')) throw Object.assign(new Error(`EIO: i/o error, ${path}`), { code: 'EIO' });
        return disk.readFileBuffer(path);
      },
    });

    const listed = await session.client.request('skills/list', {});
    const got = await session.client.request('skills/get', { uri: 'skill://locked-skill/SKILL.md' });

    expect((listed.result?.['skills'] as Entry[]).map(({ uri }) => uri)).toEqual(['skill://review-pr/SKILL.md']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('left out skill "locked-skill"'), expect.anything());
    expect(got.error?.code).toBe(-32603);

    readSkillFilesWith();
    const back = await session.client.request('skills/get', { uri: 'skill://locked-skill/SKILL.md' });
    expect((back.result?.['skill'] as Entry).resources).toHaveLength(2);
    await session.close();
    await scopeOf(server).dispose();
  });
});
