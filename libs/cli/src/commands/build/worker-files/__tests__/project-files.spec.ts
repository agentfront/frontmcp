import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

import { ProjectFiles } from '../project-files';

const ROOT = '/frontmcp-project';

describe('ProjectFiles', () => {
  let parent: string;
  let project: string;
  let files: ProjectFiles;

  beforeAll(async () => {
    parent = await realpath(await mkdtemp(join(tmpdir(), 'project-files-')));
    project = join(parent, 'app');
    for (const name of ['app/src/a.widget.tsx', 'app/src/.env', 'app/src/credentials.json', 'outside/b.widget.tsx']) {
      await mkdir(dirname(join(parent, name)), { recursive: true });
      await writeFile(join(parent, name), 'content');
    }
    await symlink('a.widget.tsx', join(project, 'src/alias.widget.tsx'));
    await symlink('../../outside/b.widget.tsx', join(project, 'src/outside.widget.tsx'));
    await symlink('credentials.json', join(project, 'src/settings.widget.tsx'));
  });

  beforeEach(async () => {
    files = await ProjectFiles.of(project);
    files.askedBy = 'tool "a"';
  });

  afterAll(async () => {
    await rm(parent, { recursive: true, force: true });
  });

  it.each(['src/a.widget.tsx', './src/../src/a.widget.tsx', `${ROOT}/src/a.widget.tsx`, 'src/alias.widget.tsx'])(
    'finds a file of the project: %s',
    async (file) => {
      expect(await files.diskPathOf(file)).toBe(join(project, 'src/a.widget.tsx'));
      expect(files.leftOut.size).toBe(0);
    },
  );

  it.each([
    ['src/.env', 'is named like a secret'],
    ['src/settings.widget.tsx', 'is behind a link to a file or folder named like a secret'],
    ['src/outside.widget.tsx', 'is behind a link that leaves the project folder'],
  ])('leaves out %s, which %s', async (file, reason) => {
    await expect(files.diskPathOf(file)).rejects.toMatchObject({ code: 'ENOENT' });
    expect([...files.leftOut.values()]).toEqual([{ path: `${ROOT}/${file}`, reason, askedBy: 'tool "a"' }]);
  });

  it('answers for a missing file as the disk does, and leaves nothing out for it', async () => {
    await expect(files.diskPathOf('src/missing.widget.tsx')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(files.leftOut.size).toBe(0);
  });

  it('refuses a path that is not below the project folder, and says how to write one', async () => {
    const absolute = join(project, 'src/a.widget.tsx');
    await expect(files.diskPathOf(absolute)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(files.diskPathOf('../outside/b.widget.tsx')).rejects.toMatchObject({ code: 'ENOENT' });

    expect([...files.leftOut.values()].map(({ path, reason }) => [path, reason])).toEqual([
      [absolute, expect.stringContaining('new URL(..., import.meta.url)')],
      ['../outside/b.widget.tsx', expect.stringContaining('is not below the project folder')],
    ]);
  });
});
