/**
 * `skill://<path>/SKILL.md` serves a skill directory's own `SKILL.md` from disk; a skill registered from another file
 * serves the `SKILL.md` its content renders, and a skill directory whose `SKILL.md` is gone answers not found.
 */
import 'reflect-metadata';

import { tmpdir } from 'node:os';

import { joinPath, mkdir, mkdtemp, unlink, writeFile } from '@frontmcp/utils';

import { createTestFetchServer, type TestFetchServer } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { RawSessionClient } from '../../../__test-utils__/helpers/raw-session-client';
import { App, type SkillFileRecord } from '../../../common';
import { SkillKind } from '../../../common/records/skill.record';
import { type Scope } from '../../../scope/scope.instance';
import { createInMemoryServer } from '../../../transport/in-memory-server';
import { skillDir } from '../../skill-directory-loader';

async function writeCatalog(): Promise<{ catalog: string; reports: SkillFileRecord }> {
  const catalog = joinPath(await mkdtemp(joinPath(tmpdir(), 'file-record-read-')), 'catalog');
  await mkdir(catalog, { recursive: true });
  await writeFile(joinPath(catalog, 'SKILL.md'), '---\nname: other\ndescription: Another skill\n---\n\nOther body.');
  await writeFile(joinPath(catalog, 'notes.txt'), 'not part of any skill');
  const reports: SkillFileRecord = {
    kind: SkillKind.FILE,
    provide: Symbol('skill:reports'),
    metadata: { name: 'reports', description: 'Build the weekly reports', instructions: 'Render the reports.' },
    filePath: joinPath(catalog, 'reports.skill.md'),
  };
  return { catalog, reports };
}

async function writeVanishingSkill(): Promise<string> {
  const dir = joinPath(await mkdtemp(joinPath(tmpdir(), 'file-record-read-')), 'vanishing');
  await mkdir(dir, { recursive: true });
  await writeFile(joinPath(dir, 'SKILL.md'), '---\nname: vanishing\ndescription: Goes away\n---\n\nGone soon.');
  return dir;
}

describe('SKILL.md of FILE skill records', () => {
  let server: TestFetchServer;
  let client: RawSessionClient;
  let close: () => Promise<void>;
  let vanishingDir: string;

  beforeAll(async () => {
    const { reports } = await writeCatalog();
    vanishingDir = await writeVanishingSkill();
    @App({ id: 'desk', name: 'Desk', skills: [reports, await skillDir(vanishingDir)] })
    class DeskApp {}
    server = await createTestFetchServer({ info: { name: 'file-record-read', version: '1.0.0' }, apps: [DeskApp] });
    const inMemory = await createInMemoryServer(server.instance.getScopes()[0] as Scope);
    client = new RawSessionClient(inMemory.clientTransport);
    await client.initialize();
    close = inMemory.close;
  });

  afterAll(async () => {
    await close();
    await (server.instance.getScopes()[0] as Scope).dispose();
  });

  it("renders a skill registered from a non-SKILL.md file from its content, not the folder's SKILL.md", async () => {
    const reply = await client.request('resources/read', { uri: 'skill://reports/SKILL.md' });
    const text = (reply.result?.['contents'] as Array<{ text?: string }>)[0]?.text ?? '';

    expect(text).toContain('name: reports');
    expect(text).toContain('Render the reports.');
    expect(text).not.toContain('Other body.');
  });

  it("does not publish the other files of that file's folder", async () => {
    const reply = await client.request('resources/read', { uri: 'skill://reports/notes.txt' });

    expect(reply.error?.code).toBe(-32602);
  });

  it('answers a read of a skill directory whose SKILL.md was removed as not found', async () => {
    await unlink(joinPath(vanishingDir, 'SKILL.md'));

    const reply = await client.request('resources/read', { uri: 'skill://vanishing/SKILL.md' });

    expect(reply.error?.code).toBe(-32602);
  });
});
