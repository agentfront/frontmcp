/**
 * `resources/directory/read` (SEP-2640) lists the direct children of a directory inside a skill: its
 * subdirectories as `inode/directory`, and its files with the type and size `resources/read` serves.
 */
import 'reflect-metadata';

import { tmpdir } from 'node:os';

import { joinPath, mkdir, mkdtemp, writeFile } from '@frontmcp/utils';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { RawSessionClient } from '../../../__test-utils__/helpers/raw-session-client';
import { App, Skill, type FrontMcpConfigInput } from '../../../common';
import { type Scope } from '../../../scope/scope.instance';
import { createInMemoryServer } from '../../../transport/in-memory-server';
import { skillDir } from '../../skill-directory-loader';

const SKILLS_EXTENSION_ID = 'io.modelcontextprotocol/skills';

@Skill({
  name: 'secret-helper',
  description: 'Hidden from discovery',
  instructions: 'Only for those who know its URI.',
  hideFromDiscovery: true,
})
class SecretHelperSkill {}

/** A skill directory with nested folders. */
async function writeDeploySkill(): Promise<string> {
  const dir = joinPath(await mkdtemp(joinPath(tmpdir(), 'directory-read-')), 'deploy-app');
  await mkdir(joinPath(dir, 'references', 'cloud'), { recursive: true });
  await mkdir(joinPath(dir, 'scripts'), { recursive: true });
  await writeFile(joinPath(dir, 'SKILL.md'), '---\nname: deploy-app\ndescription: Deploy the app\n---\n\nDeploy it.');
  await writeFile(joinPath(dir, 'references', 'rollback.md'), '# Rollback');
  await writeFile(joinPath(dir, 'references', 'cloud', 'aws.md'), '# AWS');
  await writeFile(joinPath(dir, 'scripts', 'deploy.sh'), 'echo deploy');
  await writeFile(joinPath(dir, 'LICENSE'), 'MIT License');
  return dir;
}

async function configWith(extra: Partial<FrontMcpConfigInput> = {}): Promise<FrontMcpConfigInput> {
  @App({ id: 'desk', name: 'Desk', skills: [SecretHelperSkill, await skillDir(await writeDeploySkill())] })
  class DeskApp {}
  return { info: { name: 'directory-read', version: '1.0.0' }, apps: [DeskApp], ...extra };
}

function scopeOf(server: TestFetchServer): Scope {
  return server.instance.getScopes()[0] as Scope;
}

describe('resources/directory/read', () => {
  let server: TestFetchServer;
  let client: RawSessionClient;
  let initialized: Awaited<ReturnType<RawSessionClient['initialize']>>;
  let close: () => Promise<void>;

  beforeAll(async () => {
    server = await createTestFetchServer(await configWith());
    const inMemory = await createInMemoryServer(scopeOf(server));
    client = new RawSessionClient(inMemory.clientTransport);
    initialized = await client.initialize();
    close = inMemory.close;
  });

  afterAll(async () => {
    await close();
    await scopeOf(server).dispose();
  });

  async function childrenOf(uri: string) {
    const reply = await client.request('resources/directory/read', { uri });
    return reply.result?.['resources'] as Array<Record<string, unknown>>;
  }

  it('declares directoryRead on the extension', () => {
    const capabilities = initialized.result?.['capabilities'] as { extensions?: Record<string, unknown> };

    expect(capabilities.extensions?.[SKILLS_EXTENSION_ID]).toEqual({ directoryRead: true });
  });

  it("lists a skill root's files with their type and size, and its subdirectories", async () => {
    const skillMd = await client.request('resources/read', { uri: 'skill://deploy-app/SKILL.md' });
    const [content] = skillMd.result?.['contents'] as Array<{ text: string }>;

    expect(await childrenOf('skill://deploy-app')).toEqual([
      { uri: 'skill://deploy-app/LICENSE', name: 'LICENSE', mimeType: 'application/octet-stream', size: 11 },
      {
        uri: 'skill://deploy-app/SKILL.md',
        name: 'SKILL.md',
        mimeType: 'text/markdown',
        size: new TextEncoder().encode(content.text).byteLength,
      },
      { uri: 'skill://deploy-app/references', name: 'references', mimeType: 'inode/directory' },
      { uri: 'skill://deploy-app/scripts', name: 'scripts', mimeType: 'inode/directory' },
    ]);
  });

  it('lists a nested directory, with or without a trailing slash', async () => {
    const expected = [
      { uri: 'skill://deploy-app/references/cloud', name: 'cloud', mimeType: 'inode/directory' },
      { uri: 'skill://deploy-app/references/rollback.md', name: 'rollback.md', mimeType: 'text/markdown', size: 10 },
    ];

    expect(await childrenOf('skill://deploy-app/references')).toEqual(expected);
    expect(await childrenOf('skill://deploy-app/references/')).toEqual(expected);
    expect(await childrenOf('skill://deploy-app/references/cloud')).toEqual([
      { uri: 'skill://deploy-app/references/cloud/aws.md', name: 'aws.md', mimeType: 'text/markdown', size: 5 },
    ]);
  });

  it('lists the root of a skill hidden from discovery', async () => {
    expect((await childrenOf('skill://secret-helper'))?.map((child) => child.name)).toEqual(['SKILL.md']);
  });

  it('answers a file, a missing directory or another URI with invalid params', async () => {
    for (const uri of [
      'skill://deploy-app/SKILL.md',
      'skill://deploy-app/LICENSE',
      'skill://deploy-app/missing',
      'skill://missing',
      'file:///etc',
    ]) {
      const reply = await client.request('resources/directory/read', { uri });
      expect({ uri, code: reply.error?.code }).toEqual({ uri, code: -32602 });
    }
  });

  it('answers an invalid cursor with invalid params', async () => {
    const reply = await client.request('resources/directory/read', { uri: 'skill://deploy-app', cursor: 'nope' });

    expect(reply.error?.code).toBe(-32602);
  });

  it('carries ttlMs and cacheScope under protocol 2026-07-28', async () => {
    const { message } = await rpc20260728(server.handler, 'resources/directory/read', { uri: 'skill://deploy-app' });

    expect(message.result).toMatchObject({ ttlMs: 60_000, cacheScope: 'public' });
    expect((message.result?.['resources'] as unknown[]).length).toBe(4);
  });
});

describe('resources/directory/read with skillsConfig.mcpResources: false', () => {
  it('is not served', async () => {
    const server = await createTestFetchServer(await configWith({ skillsConfig: { mcpResources: false } }));
    const inMemory = await createInMemoryServer(scopeOf(server));
    const client = new RawSessionClient(inMemory.clientTransport);
    await client.initialize();

    const reply = await client.request('resources/directory/read', { uri: 'skill://deploy-app' });

    expect(reply.error?.code).toBe(-32601);
    await inMemory.close();
    await scopeOf(server).dispose();
  });
});

describe('resources/directory/read paging', () => {
  it('pages a directory of 101 children by 100, with a nextCursor to the last one', async () => {
    const dir = joinPath(await mkdtemp(joinPath(tmpdir(), 'directory-paging-')), 'many-files');
    await mkdir(joinPath(dir, 'assets'), { recursive: true });
    await writeFile(joinPath(dir, 'SKILL.md'), '---\nname: many-files\ndescription: Many files\n---\n\nBody.');
    const names = Array.from({ length: 101 }, (_, index) => `file-${String(index).padStart(3, '0')}.txt`);
    for (const name of names) await writeFile(joinPath(dir, 'assets', name), name);
    @App({ id: 'desk', name: 'Desk', skills: [await skillDir(dir)] })
    class DeskApp {}
    const server = await createTestFetchServer({
      info: { name: 'directory-paging', version: '1.0.0' },
      apps: [DeskApp],
    });
    const inMemory = await createInMemoryServer(scopeOf(server));
    const client = new RawSessionClient(inMemory.clientTransport);
    await client.initialize();

    const first = await client.request('resources/directory/read', { uri: 'skill://many-files/assets' });
    const second = await client.request('resources/directory/read', {
      uri: 'skill://many-files/assets',
      cursor: first.result?.['nextCursor'],
    });
    const namesOf = (reply: typeof first) =>
      (reply.result?.['resources'] as Array<{ name: string }>).map((c) => c.name);

    expect(namesOf(first)).toEqual(names.slice(0, 100));
    expect(first.result?.['nextCursor']).toEqual(expect.any(String));
    expect(namesOf(second)).toEqual([names[100]]);
    expect(second.result).not.toHaveProperty('nextCursor');
    await inMemory.close();
    await scopeOf(server).dispose();
  });
});
