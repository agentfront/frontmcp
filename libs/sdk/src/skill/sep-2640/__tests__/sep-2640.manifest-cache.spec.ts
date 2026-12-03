/**
 * `skills/list` reads a skill's files once per version of its content, not on every request: a second listing
 * reads no unchanged file, and a reloaded skill is read again.
 */
import 'reflect-metadata';

import { tmpdir } from 'node:os';

import { joinPath, mkdir, mkdtemp, writeFile } from '@frontmcp/utils';

import { createTestFetchServer, type TestFetchServer } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { RawSessionClient } from '../../../__test-utils__/helpers/raw-session-client';
import { App } from '../../../common';
import { type Scope } from '../../../scope/scope.instance';
import { createInMemoryServer } from '../../../transport/in-memory-server';
import { skillDir } from '../../skill-directory-loader';
import type { SkillInstance } from '../../skill.instance';

jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual('@frontmcp/utils');
  return { ...actual, readFileBuffer: jest.fn(actual.readFileBuffer), readdir: jest.fn(actual.readdir) };
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const utils = require('@frontmcp/utils') as { readFileBuffer: jest.Mock; readdir: jest.Mock };

let skillDirPath = '';

async function writeDeploySkill(): Promise<string> {
  const dir = joinPath(await mkdtemp(joinPath(tmpdir(), 'manifest-cache-')), 'deploy-app');
  await mkdir(joinPath(dir, 'references'), { recursive: true });
  await writeFile(joinPath(dir, 'SKILL.md'), '---\nname: deploy-app\ndescription: Deploy the app\n---\n\nDeploy it.');
  await writeFile(joinPath(dir, 'references', 'rollback.md'), '# Rollback');
  await writeFile(joinPath(dir, 'LICENSE'), 'MIT');
  skillDirPath = dir;
  return dir;
}

describe('the skills/list manifest cache', () => {
  let server: TestFetchServer;
  let client: RawSessionClient;
  let close: () => Promise<void>;

  beforeAll(async () => {
    @App({ id: 'desk', name: 'Desk', skills: [await skillDir(await writeDeploySkill())] })
    class DeskApp {}
    server = await createTestFetchServer({ info: { name: 'manifest-cache', version: '1.0.0' }, apps: [DeskApp] });
    const inMemory = await createInMemoryServer(server.instance.getScopes()[0] as Scope);
    client = new RawSessionClient(inMemory.clientTransport);
    await client.initialize();
    close = inMemory.close;
  });

  afterAll(async () => {
    await close();
    await (server.instance.getScopes()[0] as Scope).dispose();
  });

  const listed = async () => (await client.request('skills/list', {})).result?.['skills'];
  const fileReads = () => utils.readFileBuffer.mock.calls.length + utils.readdir.mock.calls.length;

  it('reads no unchanged file for a second listing, and answers the same entries', async () => {
    const first = await listed();
    const readsBefore = fileReads();

    const second = await listed();

    expect(fileReads()).toBe(readsBefore);
    expect(second).toEqual(first);
  });

  it('reads the files again once one changes or one is added, and lists their new digests', async () => {
    type Entry = { uri: string; resources: Array<{ uri: string; size: number }> };
    await listed();
    await writeFile(joinPath(skillDirPath, 'LICENSE'), 'MIT License, changed');
    await writeFile(joinPath(skillDirPath, 'references', 'added.md'), '# Added');

    const [entry] = (await listed()) as Entry[];

    expect(entry.resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ uri: 'skill://deploy-app/LICENSE', size: 'MIT License, changed'.length }),
        expect.objectContaining({ uri: 'skill://deploy-app/references/added.md' }),
      ]),
    );
  });

  it('reads the files again once the skill is reloaded', async () => {
    await listed();
    const readsBefore = fileReads();
    const [skill] = (server.instance.getScopes()[0] as Scope).skills.getSkills() as SkillInstance[];

    skill.clearCache();
    await listed();

    expect(fileReads()).toBeGreaterThan(readsBefore);
  });
});
