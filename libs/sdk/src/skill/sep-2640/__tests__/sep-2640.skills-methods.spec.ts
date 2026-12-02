/**
 * `skills/list` and `skills/get` answer SEP-2640 entries: each skill's `SKILL.md` URI, its frontmatter
 * verbatim, and every file it serves with the digest and size of the bytes `resources/read` returns.
 * The fields `skills/list` answered before stay beside them.
 */
import 'reflect-metadata';

import { tmpdir } from 'node:os';

import { chmod, joinPath, mkdir, mkdtemp, sha256Hex, writeFile } from '@frontmcp/utils';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { RawSessionClient } from '../../../__test-utils__/helpers/raw-session-client';
import { App, FlowHooksOf, Plugin, Skill, type FrontMcpConfigInput } from '../../../common';
import { type Scope } from '../../../scope/scope.instance';
import { createInMemoryServer } from '../../../transport/in-memory-server';
import { skillDir } from '../../skill-directory-loader';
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

  it('lists each discoverable skill with its SKILL.md URI and the fields it had before', async () => {
    const skills = await listAll();

    expect(skills.map((skill) => skill.uri).sort()).toEqual([
      'skill://deploy-app/SKILL.md',
      'skill://review-pr/SKILL.md',
    ]);
    expect(skills.find((skill) => skill.uri === 'skill://review-pr/SKILL.md')).toMatchObject({
      id: 'review-pr',
      name: 'review-pr',
      description: 'Review a pull request',
      tags: ['git'],
      priority: 2,
      frontmatter: { name: 'review-pr', description: 'Review a pull request' },
    });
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

  it('pages through nextCursor, and still pages by offset and limit with total and hasMore', async () => {
    const first = await session.client.request('skills/list', { limit: 1 });
    const second = await session.client.request('skills/list', { cursor: first.result?.['nextCursor'] });
    const byOffset = await session.client.request('skills/list', { offset: 1, limit: 1 });

    expect(first.result).toMatchObject({ total: 2, hasMore: true, nextCursor: expect.any(String) });
    expect(second.result).toMatchObject({ total: 2, hasMore: false });
    expect(second.result).not.toHaveProperty('nextCursor');
    expect(second.result?.['skills']).toEqual(byOffset.result?.['skills']);
  });

  it('pages a fractional offset as slice() does, with a nextCursor that pages on', async () => {
    const fractional = await session.client.request('skills/list', { offset: 0.5, limit: 1 });
    const whole = await session.client.request('skills/list', { offset: 0, limit: 1 });
    const next = await session.client.request('skills/list', { cursor: fractional.result?.['nextCursor'] });

    expect(fractional.result).toEqual(whole.result);
    expect(next.error).toBeUndefined();
    expect(next.result).toMatchObject({ hasMore: false });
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

  it('lists skills as before, without SEP-2640 fields, and does not serve skills/get', async () => {
    const listed = await session.client.request('skills/list', {});
    const got = await session.client.request('skills/get', { uri: 'skill://review-pr/SKILL.md' });

    expect(listed.result).toMatchObject({ total: 2, hasMore: false });
    for (const skill of listed.result?.['skills'] as Array<Record<string, unknown>>) {
      expect(skill).not.toHaveProperty('uri');
      expect(skill).not.toHaveProperty('resources');
    }
    expect(got.error?.code).toBe(-32601);
  });
});

describe('skills/list with a skill whose files cannot be read', () => {
  // root reads a file whatever its mode, so the unreadable file can't be made there
  const itUnlessRoot = process.getuid?.() === 0 ? it.skip : it;

  itUnlessRoot('lists it with "dynamic" files beside the full entries of the others', async () => {
    const dir = joinPath(await mkdtemp(joinPath(tmpdir(), 'unreadable-')), 'locked-skill');
    await mkdir(joinPath(dir, 'assets'), { recursive: true });
    await writeFile(
      joinPath(dir, 'SKILL.md'),
      '---\nname: locked-skill\ndescription: One file is unreadable\n---\n\nBody.',
    );
    await writeFile(joinPath(dir, 'assets', 'locked.txt'), 'secret');
    // Not missing but unreadable: reading it fails with EACCES, which is not a not-found
    await chmod(joinPath(dir, 'assets', 'locked.txt'), 0o000);

    @App({ id: 'desk', name: 'Desk', skills: [ReviewPrSkill, await skillDir(dir)] })
    class DeskApp {}
    const server = await createTestFetchServer({ info: { name: 'locked-skill', version: '1.0.0' }, apps: [DeskApp] });
    const session = await openSession(server);

    const reply = await session.client.request('skills/list', {});
    const skills = reply.result?.['skills'] as Entry[] | undefined;

    expect(reply.error).toBeUndefined();
    expect(skills?.find((skill) => skill.name === 'locked-skill')).toMatchObject({
      uri: 'skill://locked-skill/SKILL.md',
      frontmatter: { name: 'locked-skill', description: 'One file is unreadable' },
      resources: 'dynamic',
    });
    expect(skills?.find((skill) => skill.name === 'review-pr')?.resources).toEqual([
      expect.objectContaining({ uri: 'skill://review-pr/SKILL.md' }),
    ]);
    await chmod(joinPath(dir, 'assets', 'locked.txt'), 0o600);
    await session.close();
    await scopeOf(server).dispose();
  });
});
