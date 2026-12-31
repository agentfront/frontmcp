import 'reflect-metadata';

import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { app, connect, listServerFiles, LogLevel, readSkillFilesWith, skill } from '@frontmcp/sdk';

import { BUNDLED_PROJECT_ROOT, ProjectFiles } from '../project-files';

describe('the skill folders of a server that boots in a Worker build', () => {
  let project: string;
  let files: ProjectFiles;

  beforeAll(async () => {
    project = await realpath(await mkdtemp(join(tmpdir(), 'skill-folders-')));
    await mkdir(join(project, 'review/references'), { recursive: true });
    await mkdir(join(project, 'review/.private'));
    await writeFile(join(project, 'review/review.md'), 'Read the diff.');
    await writeFile(join(project, 'review/references/checklist.md'), 'Look for tests.');
    await symlink('.private', join(project, 'review/scripts'));
  });

  beforeEach(async () => {
    files = await ProjectFiles.of(project);
    readSkillFilesWith(files);
  });

  afterEach(() => readSkillFilesWith());

  afterAll(() => rm(project, { recursive: true, force: true }));

  /** A server with a skill that names its files from `folder`. */
  const serverWith = (folder: string) => {
    const review = skill({
      name: 'review',
      description: 'Review a change',
      instructions: { file: `${folder}/review.md` },
      resources: { references: `${folder}/references`, scripts: `${folder}/scripts` },
    });
    return {
      info: { name: 'desk', version: '1.0.0' },
      apps: [app({ id: 'desk', name: 'Desk', skills: [review] })],
      logging: { level: LogLevel.Off },
    };
  };

  it('are found on the disk, without the hidden ones and without a word of files that are not bundled', async () => {
    // The module names no folder of this machine, so the files are looked for below the working directory
    const cwd = jest.spyOn(process, 'cwd').mockReturnValue(project);
    const client = await connect(serverWith('.'));
    try {
      files.leftOut.clear();
      const { entries } = await client.collectSkillAssets();

      expect(entries.map(({ resources }) => resources)).toEqual([{ references: join(project, 'review/references') }]);
      expect([...files.leftOut.values()]).toEqual([]);
    } finally {
      await client.close();
      cwd.mockRestore();
    }
  });

  it('are still told of when the server names them by their path on this machine', async () => {
    await listServerFiles(serverWith(join(project, 'review')), BUNDLED_PROJECT_ROOT);

    expect([...files.leftOut.values()]).toContainEqual(
      expect.objectContaining({
        path: 'review/review.md',
        reason: expect.stringContaining('does not start from the module that names it'),
      }),
    );
    expect(files.skillFiles).toEqual({});
  });
});
