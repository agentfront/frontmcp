import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

import { bundledPathOf, ProjectFiles } from '../project-files';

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
      'app/package.json': '{ "dependencies": { "@desk/shared": "*" }, "devDependencies": { "charts": "*" } }',
      'app/node_modules/charts/dist/bar.js': 'export {}',
      'app/node_modules/charts/credentials.json': '{}',
      'packages/shared/src/button.tsx': 'export {}',
      'packages/shared/.env': 'A=1',
      'packages/other/index.ts': 'export {}',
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
    await mkdir(join(project, 'node_modules/@desk'));
    await symlink('../../../packages/shared', join(project, 'node_modules/@desk/shared'));
    await symlink('../../../packages/other', join(project, 'node_modules/@desk/other'));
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

  it.each([
    ['a path made with process.cwd()', 'app/skills/a/SKILL.md', 'skills/a/SKILL.md', 'made with process.cwd()'],
    ['a path from the folder the build starts the server in', 'app/.frontmcp-extract-x1/b.md', 'b.md', 'under another name'],
    ['a file of an installed package', 'app/node_modules/charts/dist/bar.js', 'charts/dist/bar.js', 'package "charts"'],
    ['a file of a workspace package', 'packages/shared/src/button.tsx', '@desk/shared/src/button.tsx', '"@desk/shared"'],
  ])('refuses %s, and says what to write instead', async (_case, file, path, reason) => {
    await expect(files.readFile(join(parent, file))).rejects.toMatchObject({ code: 'ENOENT' });

    expect([...files.leftOut.values()]).toEqual([{ path, reason: expect.stringContaining(reason) }]);
  });

  it('refuses a path outside the project folder', async () => {
    await expect(files.readFile('../outside/notes.md')).rejects.toMatchObject({ code: 'ENOENT' });

    expect([...files.leftOut.values()]).toEqual([
      { path: '../outside/notes.md', reason: 'is outside the project folder' },
    ]);
  });

  it.each([
    ['a file of the project', 'app/skills/a/SKILL.md', undefined],
    ['a file of an installed package', 'app/node_modules/charts/dist/bar.js', undefined],
    ['a file of a workspace package that package.json names', 'app/node_modules/@desk/shared/src/button.tsx', undefined],
    ['a file of one that it does not name', 'packages/other/index.ts', '../packages/other/index.ts, which is outside'],
    ['a file outside the project', 'outside/notes.md', '../outside/notes.md, which is outside the project folder'],
    ['a link to one', 'app/skills/a/outside.md', '../outside/notes.md, which is outside the project folder'],
    ['a secret of the project', 'app/skills/a/signing.key', 'skills/a/signing.key, which is named like a secret'],
    ['a secret of an installed package', 'app/node_modules/charts/credentials.json', 'which is named like a secret'],
    ['a secret of a workspace package', 'packages/shared/.env', '../packages/shared/.env, which is named like a secret'],
  ])('judges what a widget is built from by where it is: %s', async (_case, file, refusal) => {
    expect(await files.refusalOf(join(parent, file))).toEqual(refusal && expect.stringContaining(refusal));
  });

  it('writes a path that Windows gives below the bundled root as the Worker does', () => {
    expect(bundledPathOf('C:\\frontmcp-project\\src\\..\\a.tsx', true)).toBe(`${ROOT}/a.tsx`);
    expect(bundledPathOf('/C:/frontmcp-project/src/SKILL.md', true)).toBe(`${ROOT}/src/SKILL.md`);
    expect(bundledPathOf('.\\src\\a.tsx', true)).toBe(`${ROOT}/src/a.tsx`);
    expect(bundledPathOf('src/a\\b.tsx', false)).toBe(`${ROOT}/src/a\\b.tsx`);
  });
});
