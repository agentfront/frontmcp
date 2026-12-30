/**
 * Files and folders of a skill whose names begin with a dot are not part of it: they are neither listed nor read,
 * and the start says how many were left out.
 */
import 'reflect-metadata';

import { tmpdir } from 'node:os';

import { joinPath, mkdir, mkdtemp, rm, symlink, writeFile } from '@frontmcp/utils';

import { createTestFetchServer, rpc20260728 } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, type FrontMcpLogger } from '../../../common';
import { skillDir } from '../../skill-directory-loader';
import { isHiddenFile } from '../../skill-hidden-files';
import type { SkillInstance } from '../../skill.instance';
import { warnHiddenFiles } from '../sep-2640.skill-entry';

let workspace: string;

async function writeSkillFolder(files: string[]): Promise<string> {
  const folder = joinPath(workspace, '.agent', 'demo');
  for (const file of ['SKILL.md', ...files]) {
    await mkdir(joinPath(folder, ...file.split('/').slice(0, -1)), { recursive: true });
    const text = file === 'SKILL.md' ? '---\nname: demo\ndescription: Demo\n---\n\nBody.\n' : `Text of ${file}`;
    await writeFile(joinPath(folder, ...file.split('/')), text);
  }
  return folder;
}

async function warningsFor(folder: string): Promise<string[]> {
  const warn = jest.fn();
  const instance = { getPublishedDir: () => folder } as unknown as SkillInstance;
  await warnHiddenFiles(instance, { warn } as unknown as FrontMcpLogger);
  return warn.mock.calls.map(([message]) => message);
}

beforeEach(async () => {
  workspace = await mkdtemp(joinPath(tmpdir(), 'skill-files-'));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

describe('files of a skill whose names begin with a dot', () => {
  it('are neither listed nor read, and the files beside them are', async () => {
    const folder = await writeSkillFolder(['references/guide.md', 'references/.draft.md', '.notes/todo.md']);
    @App({ id: 'desk', name: 'Desk', skills: [await skillDir(folder)] })
    class DeskApp {}
    const { handler } = await createTestFetchServer({
      info: { name: 'skill-files', version: '1.0.0' },
      apps: [DeskApp],
    });
    const read = async (file: string) =>
      (await rpc20260728(handler, 'resources/read', { uri: `skill://demo/${file}` })).message;

    const listed = (await rpc20260728(handler, 'skills/list', {})).message;

    expect(JSON.stringify(listed)).toContain('references/guide.md');
    expect(JSON.stringify(listed)).not.toMatch(/draft|todo/);
    expect(JSON.stringify(await read('references/guide.md'))).toContain('Text of references/guide.md');
    expect(await read('references/.draft.md')).toMatchObject({ error: { code: -32602 } });
    expect(await read('.notes/todo.md')).toMatchObject({ error: { code: -32602 } });
  });

  it('do not include those of a mounted Kubernetes volume, which are links into its `..data` folder', async () => {
    const folder = await writeSkillFolder(['references/..2026_12_30/guide.md']);
    await symlink('..2026_12_30', joinPath(folder, 'references', '..data'));
    await symlink('..data/guide.md', joinPath(folder, 'references', 'guide.md'));
    @App({ id: 'desk', name: 'Desk', skills: [await skillDir(folder)] })
    class DeskApp {}
    const { handler } = await createTestFetchServer({
      info: { name: 'mounted-skill', version: '1.0.0' },
      apps: [DeskApp],
    });

    const listed = JSON.stringify((await rpc20260728(handler, 'skills/list', {})).message);
    const guide = (await rpc20260728(handler, 'resources/read', { uri: 'skill://demo/references/guide.md' })).message;

    expect(listed).toContain('skill://demo/references/guide.md');
    expect(listed).not.toContain('..2026_12_30');
    expect(JSON.stringify(guide)).toContain('Text of references/');
    expect(await warningsFor(folder)).toEqual([]);
  });

  it('are counted in one warning that names the folder, without what the system and package managers write', async () => {
    const folder = await writeSkillFolder(['.notes/a.md', '.notes/b.md', 'docs/.draft.md', '.DS_Store']);
    await mkdir(joinPath(folder, 'node_modules', '.bin'), { recursive: true });

    expect(await warningsFor(folder)).toEqual([expect.stringContaining(`${folder}: 2 files or folders`)]);
  });

  it('need no warning when there are none', async () => {
    expect(await warningsFor(await writeSkillFolder(['docs/guide.md']))).toEqual([]);
  });

  it('include a link that leads to one, and not a link that leads nowhere', async () => {
    const folder = await writeSkillFolder(['.draft.md', 'guide.md']);
    await symlink('.draft.md', joinPath(folder, 'linked.md'));
    await symlink('guide.md', joinPath(folder, 'open.md'));
    await symlink('gone.md', joinPath(folder, 'broken.md'));

    const hidden = await Promise.all(
      ['linked.md', 'open.md', 'broken.md'].map((name) => isHiddenFile(folder, joinPath(folder, name))),
    );

    expect(hidden).toEqual([true, false, false]);
  });
});
