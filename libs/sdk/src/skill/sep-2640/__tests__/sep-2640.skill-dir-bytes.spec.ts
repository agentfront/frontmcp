/**
 * A `skillDir()` skill serves its files as they are on disk: `SKILL.md` with its own frontmatter and layout, and
 * each reference with its frontmatter, at the paths the directory holds them, with digests of those bytes.
 */
import 'reflect-metadata';

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';

import { createTestFetchServer } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { RawSessionClient } from '../../../__test-utils__/helpers/raw-session-client';
import { App } from '../../../common';
import { type Scope } from '../../../scope/scope.instance';
import { createInMemoryServer } from '../../../transport/in-memory-server';
import { skillDir } from '../../skill-directory-loader';

const SKILL_MD =
  '---\nname: deploy-app\ndescription: Deploy the app\nlicense: MIT\nmetadata:\n  owner: platform\n---\n\n' +
  '# Deploy\n\nSee [rollback](references/rollback.md).   \n\n\n';
const ROLLBACK_MD = '---\nname: rollback\ntitle: Rollback\n---\n\n# Rollback\n\nRevert the release.\n';

const digestOf = (text: string) => `sha256:${createHash('sha256').update(text, 'utf-8').digest('hex')}`;

async function writeSkillDir(): Promise<string> {
  const dir = joinPath(await mkdtemp(joinPath(tmpdir(), 'skill-dir-bytes-')), 'deploy-app');
  await mkdir(joinPath(dir, 'references', 'ops'), { recursive: true });
  await writeFile(joinPath(dir, 'SKILL.md'), SKILL_MD);
  await writeFile(joinPath(dir, 'references', 'ops', 'rollback.md'), ROLLBACK_MD);
  return dir;
}

describe('a skillDir() skill served byte-for-byte', () => {
  let scope: Scope;
  let client: RawSessionClient;
  let close: () => Promise<void>;

  beforeAll(async () => {
    @App({ id: 'desk', name: 'Desk', skills: [await skillDir(await writeSkillDir())] })
    class DeskApp {}
    const server = await createTestFetchServer({
      info: { name: 'skill-dir-bytes', version: '1.0.0' },
      apps: [DeskApp],
    });
    scope = server.instance.getScopes()[0] as Scope;
    const inMemory = await createInMemoryServer(scope);
    client = new RawSessionClient(inMemory.clientTransport);
    await client.initialize();
    close = inMemory.close;
  });

  afterAll(async () => {
    await close();
    await scope.dispose();
  });

  const textOf = async (uri: string) => {
    const reply = await client.request('resources/read', { uri });
    return (reply.result?.['contents'] as Array<{ text: string }>)[0].text;
  };

  it('reads SKILL.md and each reference as the bytes on disk', async () => {
    expect(await textOf('skill://deploy-app/SKILL.md')).toBe(SKILL_MD);
    expect(await textOf('skill://deploy-app/references/ops/rollback.md')).toBe(ROLLBACK_MD);
  });

  it('serves a reference only at the path the directory holds it', async () => {
    const leaf = await client.request('resources/read', { uri: 'skill://deploy-app/references/rollback.md' });

    expect(leaf.error?.code).toBe(-32602);
  });

  it('lists the frontmatter of the file and the digests of the bytes it serves', async () => {
    const reply = await client.request('skills/get', { uri: 'skill://deploy-app/SKILL.md' });
    const entry = reply.result?.['skill'] as {
      frontmatter: Record<string, unknown>;
      resources: Array<{ uri: string; digest: string; size: number }>;
    };

    expect(entry.frontmatter).toEqual({
      name: 'deploy-app',
      description: 'Deploy the app',
      license: 'MIT',
      metadata: { owner: 'platform' },
    });
    expect(entry.resources).toEqual([
      { uri: 'skill://deploy-app/SKILL.md', digest: digestOf(SKILL_MD), size: Buffer.byteLength(SKILL_MD) },
      {
        uri: 'skill://deploy-app/references/ops/rollback.md',
        digest: digestOf(ROLLBACK_MD),
        size: Buffer.byteLength(ROLLBACK_MD),
      },
    ]);
  });
});
