import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'fs/promises';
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
    const contents: Record<string, string | Buffer> = {
      'app/skills/a/SKILL.md': 'A — text',
      'app/skills/a/logo.png': Buffer.from([0xff, 0xd8, 0x00]),
      'app/skills/a/.env': 'A=1',
      'app/skills/a/.env.example': 'A=',
      'app/skills/a/signing.key': 'x',
      'app/skills/a/secrets/list.md': 'How we keep secrets',
      'outside/notes.md': 'outside',
    };
    for (const [name, content] of Object.entries(contents)) {
      await mkdir(dirname(join(parent, name)), { recursive: true });
      await writeFile(join(parent, name), content);
    }
    await symlink('../../../outside/notes.md', join(project, 'skills/a/outside.md'));
    await symlink('../../../outside', join(project, 'skills/a/outside-folder'));
    await symlink('.env', join(project, 'skills/a/settings.txt'));
    await symlink('SKILL.md', join(project, 'skills/a/alias.md'));
    await symlink('gone.md', join(project, 'skills/a/broken.md'));
  });

  beforeEach(async () => {
    files = await ProjectFiles.of(project);
  });

  afterAll(async () => {
    await rm(parent, { recursive: true, force: true });
  });

  it('keeps the files it hands out: text as text, other bytes in base64, with their modification times', async () => {
    const { mtimeMs } = await stat(join(project, 'skills/a/logo.png'));

    expect(await files.readFile(`${ROOT}/skills/a/alias.md`)).toBe('A — text');
    expect(await files.readFileBuffer('skills/a/logo.png')).toEqual(Buffer.from([0xff, 0xd8, 0x00]));

    expect(files.skillFiles).toEqual({
      [`${ROOT}/skills/a/SKILL.md`]: { text: 'A — text', modifiedAt: expect.any(Number) },
      [`${ROOT}/skills/a/logo.png`]: { base64: '/9gA', modifiedAt: mtimeMs },
    });
    expect(files.skillLinks).toEqual({ [`${ROOT}/skills/a/alias.md`]: `${ROOT}/skills/a/SKILL.md` });
    expect(files.leftOut.size).toBe(0);
  });

  it('lists a folder without what it leaves out, and says why', async () => {
    files.askedBy = 'skill "a"';

    expect((await files.readdir(`${ROOT}/skills/a`)).sort()).toEqual([
      '.env.example',
      'SKILL.md',
      'alias.md',
      'broken.md',
      'logo.png',
    ]);
    expect([...files.leftOut.values()].sort((left, right) => left.path.localeCompare(right.path))).toEqual(
      [
        ['.env', 'is named like a secret'],
        ['outside-folder', 'is behind a link that leaves the project folder'],
        ['outside.md', 'is behind a link that leaves the project folder'],
        ['secrets', 'is named like a secret'],
        ['settings.txt', 'is behind a link to a file or folder named like a secret'],
        ['signing.key', 'is named like a secret'],
      ].map(([name, reason]) => ({ path: `${ROOT}/skills/a/${name}`, reason, askedBy: 'skill "a"' })),
    );
  });

  it('names the skill that asks for a file that was left out before any skill was known', async () => {
    await expect(files.readFile('skills/a/.env')).rejects.toMatchObject({ code: 'ENOENT' });
    files.askedBy = 'skill "a"';
    await expect(files.readFile('skills/a/.env')).rejects.toMatchObject({ code: 'ENOENT' });

    expect([...files.leftOut.values()]).toEqual([
      { path: `${ROOT}/skills/a/.env`, reason: 'is named like a secret', askedBy: 'skill "a"' },
    ]);
  });

  it('answers for a missing file as the disk does, and leaves nothing out for it', async () => {
    expect(await files.fileExists('skills/a/missing.md')).toBe(false);
    await expect(files.stat('skills/a/missing.md')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(files.leftOut.size).toBe(0);
  });

  it('refuses a path that is not below the project folder, and says how to write one', async () => {
    const absolute = join(project, 'skills/a/SKILL.md');
    await expect(files.readFile(absolute)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(files.readFile('../outside/notes.md')).rejects.toMatchObject({ code: 'ENOENT' });

    expect([...files.leftOut.values()].map(({ path, reason }) => [path, reason])).toEqual([
      [absolute, expect.stringContaining('new URL(..., import.meta.url)')],
      ['../outside/notes.md', expect.stringContaining('is not below the project folder')],
    ]);
  });
});
