/**
 * A bundle that holds a server's files answers for them as Node does for the same files on a disk, and serves a skill
 * with the same bytes, digests and errors.
 */
import 'reflect-metadata';

import { mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { createTestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { RawSessionClient } from '../../__test-utils__/helpers/raw-session-client';
import { App, skill, type SkillRecord } from '../../common';
import { declaredIn } from '../../common/utils/caller-dir.utils';
import { type Scope } from '../../scope/scope.instance';
import { skillDir } from '../../skill/skill-directory-loader';
import { readSkillFilesWith, skillFiles, type SkillFileStats } from '../../skill/skill-files';
import { createInMemoryServer } from '../../transport/in-memory-server';
import {
  bundledPath,
  bundledWidgetKey,
  registerBundledFiles,
  type BundledFiles,
  type BundledSkillFile,
} from '../bundled-files';

const ROOT = '/frontmcp-project';
const COMPILED_WIDGETS = Symbol.for('frontmcp.compiledWidgets');
const LOGO = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00, 0xfe]);

let project: string;

async function writeProject(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'bundled-files-')));
  const files: Record<string, string | Buffer> = {
    'skills/handbook/SKILL.md': '---\nname: handbook\ndescription: How we work\n---\n\nAsk first — always.   \n\n',
    'skills/handbook/references/style.md': '---\nname: style\ndescription: Style guide\n---\nShort sentences.\n',
    'skills/handbook/assets/logo.png': LOGO,
    'skills/handbook/LICENSE': '\uFEFFMIT\r\n',
    'skills/review/review.md': 'Read the diff.\n',
    'skills/review/scripts/lint.sh': '#!/bin/sh\n',
  };
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), content);
  }
  await symlink('style.md', join(dir, 'skills/handbook/references/alias.md'));
  await symlink('../references', join(dir, 'skills/handbook/assets/linked'));
  await symlink('../review/review.md', join(dir, 'skills/handbook/neighbour.md'));
  return dir;
}

async function bundleOf(dir: string): Promise<BundledFiles> {
  const bundle: BundledFiles = { root: ROOT, widgets: {}, skillFiles: {}, skillLinks: {} };
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const onDisk = join(entry.parentPath, entry.name);
    const path = `${ROOT}${onDisk.slice(dir.length)}`;
    if (entry.isSymbolicLink()) {
      bundle.skillLinks[path] = `${ROOT}${resolve(entry.parentPath, await readlink(onDisk)).slice(dir.length)}`;
    } else if (entry.isFile()) {
      const bytes = await readFile(onDisk);
      const content: { text: string } | { base64: string } = entry.name.endsWith('.png')
        ? { base64: bytes.toString('base64') }
        : { text: bytes.toString('utf-8') };
      bundle.skillFiles[path] = { ...content, modifiedAt: (await stat(onDisk)).mtimeMs } as BundledSkillFile;
    }
  }
  return bundle;
}

function forgetBundle(): void {
  readSkillFilesWith();
  Reflect.deleteProperty(globalThis, COMPILED_WIDGETS);
}

beforeAll(async () => {
  project = await writeProject();
});

afterEach(forgetBundle);

afterAll(async () => {
  await rm(project, { recursive: true, force: true });
});

describe('the paths and keys of a bundle', () => {
  it.each([
    ['src/a.widget.tsx', '/frontmcp-project/src/a.widget.tsx'],
    ['./src/../a.widget.tsx', '/frontmcp-project/a.widget.tsx'],
    ['/frontmcp-project/src/a.widget.tsx', '/frontmcp-project/src/a.widget.tsx'],
    ['/elsewhere//a.widget.tsx', '/elsewhere/a.widget.tsx'],
    ['../../a.widget.tsx', '/a.widget.tsx'],
  ])('reads %s as %s', (path, expected) => {
    expect(bundledPath(ROOT, path)).toBe(expected);
  });

  it('gives one widget one key, however its path is written, and each export and build its own', () => {
    const build = { inlineReact: false, hydrate: false, transformOnly: false };
    const keyOf = (source: { file: string; exportName?: string }, changes = {}) =>
      bundledWidgetKey(ROOT, source, { ...build, ...changes });
    const key = keyOf({ file: './src/a.widget.tsx' });

    expect(keyOf({ file: '/frontmcp-project/src/a.widget.tsx', exportName: 'default' })).toBe(key);
    expect(
      new Set([
        key,
        keyOf({ file: 'src/b.widget.tsx' }),
        keyOf({ file: 'src/a.widget.tsx', exportName: 'Named' }),
        keyOf({ file: 'src/a.widget.tsx' }, { inlineReact: true }),
        keyOf({ file: 'src/a.widget.tsx' }, { hydrate: true }),
        keyOf({ file: 'src/a.widget.tsx' }, { transformOnly: true }),
      ]).size,
    ).toBe(6);
  });
});

describe('the widgets of a bundle', () => {
  const component = { mode: 'module' as const, code: 'export {}', exportName: 'A', meta: {}, peerDependencies: [] };
  const build = { inlineReact: true, hydrate: false, transformOnly: false };

  function lookup() {
    const widget = { component: component as never };
    registerBundledFiles({
      root: ROOT,
      widgets: { [bundledWidgetKey(ROOT, { file: 'src/a.widget.tsx' }, build)]: widget },
      skillFiles: {},
      skillLinks: {},
    });
    const find = Reflect.get(globalThis, COMPILED_WIDGETS) as (source: object, build: object) => unknown;
    return { find, widget };
  }

  it('finds a widget by its path', () => {
    const { find, widget } = lookup();
    expect(find({ file: '/frontmcp-project/src/a.widget.tsx' }, build)).toBe(widget);
  });

  it.each([
    ['another folder', { file: '/frontmcp-project/a.widget.tsx' }, build],
    ['another export', { file: 'src/a.widget.tsx', exportName: 'B' }, build],
    ['a build it does not hold', { file: 'src/a.widget.tsx' }, { ...build, inlineReact: false }],
    ['the page of a widget it holds', { file: 'src/a.widget.tsx' }, { ...build, transformOnly: true }],
  ])('names the widget it does not hold: %s', (_case, source, asked) => {
    expect(() => lookup().find(source, asked)).toThrow(
      `The FileSource "${source.file}" is not in this bundle. \`frontmcp build\` compiles the widgets`,
    );
  });
});

describe('the skill files of a bundle', () => {
  const describeStats = (stats: SkillFileStats) => ({
    file: stats.isFile(),
    folder: stats.isDirectory(),
    link: stats.isSymbolicLink(),
    ...(stats.isFile() ? { size: stats.size, mtimeMs: stats.mtimeMs, mtime: stats.mtime.getTime() } : {}),
  });

  /** What each file function answers for a path below `root`, or the code it fails with. */
  async function answersFor(root: string, path: string) {
    const file = `${root}/${path}`;
    const answerOf = async (answer: Promise<unknown>) => answer.catch((error: NodeJS.ErrnoException) => error.code);
    return {
      exists: await answerOf(skillFiles.fileExists(file)),
      stat: await answerOf(skillFiles.stat(file).then(describeStats)),
      lstat: await answerOf(skillFiles.lstat(file).then(describeStats)),
      names: await answerOf(skillFiles.readdir(file).then((names) => [...names].sort())),
      text: await answerOf(skillFiles.readFile(file, 'utf-8')),
      bytes: await answerOf(skillFiles.readFileBuffer(file).then((bytes) => bytes.toString('hex'))),
      real: await answerOf(skillFiles.realpath(file).then((real) => real.slice(root.length))),
    };
  }

  it.each([
    'skills/handbook/SKILL.md',
    'skills/handbook/LICENSE',
    'skills/handbook/assets/logo.png',
    'skills/handbook/assets',
    'skills/handbook/references/alias.md',
    'skills/handbook/assets/linked',
    'skills/handbook/assets/linked/style.md',
    'skills/handbook/assets/linked/alias.md',
    'skills/handbook/neighbour.md',
    'skills/handbook/../review/review.md',
    'skills/handbook/missing.md',
    'skills/handbook/assets/linked/missing.md',
    'skills',
  ])('answers for %s as Node does', async (path) => {
    const onDisk = await answersFor(project, path);
    registerBundledFiles(await bundleOf(project));

    expect(await answersFor(ROOT, path)).toEqual(onDisk);
  });

  it('tells the size of a file without reading it', async () => {
    registerBundledFiles(await bundleOf(project));
    const readBytes = jest.spyOn(Buffer, 'from');

    try {
      const { size } = await skillFiles.stat(`${ROOT}/skills/handbook/assets/logo.png`);
      expect(size).toBe(LOGO.byteLength);
      expect(readBytes).not.toHaveBeenCalled();
    } finally {
      readBytes.mockRestore();
    }
  });

  it.each(['/', '/bundle', '/bundle/'])('holds files below the root %s', async (root) => {
    const file = bundledPath(root, 'skills/a/SKILL.md');
    registerBundledFiles({ root, widgets: {}, skillFiles: { [file]: { text: 'A', modifiedAt: 1 } }, skillLinks: {} });

    expect(await skillFiles.readdir(root)).toEqual(['skills']);
    expect(await skillFiles.readFile(file, 'utf-8')).toBe('A');
    expect(await skillFiles.realpath('skills/a')).toBe(bundledPath(root, 'skills/a'));
  });

  it.each(['/elsewhere/a.md', '/bundle-2/a.md', '/bundle', 'skills/a.md', '/bundle/../a.md'])(
    'refuses %s, which is not below the root',
    (path) => {
      const link = { root: '/bundle', widgets: {}, skillFiles: {}, skillLinks: { [path]: '/bundle/b.md' } };
      const file = { ...link, skillFiles: { [path]: { text: 'A', modifiedAt: 1 } }, skillLinks: {} };

      const refusal = `The bundled skill file "${path}" is not a path below the root of its bundle, "/bundle"`;
      expect(() => registerBundledFiles(file)).toThrow(refusal);
      expect(() => registerBundledFiles(link)).toThrow(refusal);
    },
  );

  it('names a file it does not hold, and where to look', async () => {
    registerBundledFiles(await bundleOf(project));

    await expect(skillFiles.readFile('/elsewhere/a.md', 'utf-8')).rejects.toThrow(
      'ENOENT: no such file in this bundle, "/elsewhere/a.md"; the output of `frontmcp build` names the skill files',
    );
  });
});

describe('skills served from a bundle', () => {
  async function served(skills: SkillRecord[]) {
    @App({ id: 'desk', name: 'Desk', skills })
    class DeskApp {}
    const { instance } = await createTestFetchServer({
      info: { name: 'bundled-skills', version: '1.0.0' },
      apps: [DeskApp],
    });
    const scope = instance.getScopes()[0] as Scope;
    const inMemory = await createInMemoryServer(scope);
    const client = new RawSessionClient(inMemory.clientTransport);
    await client.initialize();
    const listed = (await client.request('skills/list', {})).result?.['skills'] as Array<{
      resources: Array<{ uri: string }>;
    }>;
    const contents: Record<string, unknown> = {};
    const uris = listed.flatMap(({ resources }) => resources.map(({ uri }) => uri));
    for (const uri of [...uris, 'skill://handbook/neighbour.md', 'skill://review/review.md']) {
      const { result, error } = await client.request('resources/read', { uri });
      contents[uri] = result ?? { code: error?.code, message: error?.message };
    }
    await inMemory.close();
    await scope.dispose();
    return { listed, contents };
  }

  const reviewIn = (dir: string) =>
    declaredIn(
      dir,
      skill,
    )({
      name: 'review',
      description: 'Review a change',
      instructions: { file: './review.md' },
      resources: { scripts: './scripts' },
    });

  it('lists the same files and digests, and reads the same bytes, as from the disk', async () => {
    const fromDisk = await served([
      await skillDir(join(project, 'skills/handbook')),
      reviewIn(join(project, 'skills/review')),
    ]);
    registerBundledFiles(await bundleOf(project));
    const fromBundle = await served([
      await declaredIn(`${ROOT}/skills`, skillDir)('./handbook'),
      reviewIn(`${ROOT}/skills/review`),
    ]);

    expect(Object.keys(fromDisk.contents)).toContain('skill://handbook/assets/logo.png');
    expect(fromBundle).toEqual(fromDisk);
  });

  it('finds a skill folder from the project folder when the module has none of the name', async () => {
    registerBundledFiles(await bundleOf(project));

    const record = await declaredIn(`${ROOT}/src`, skillDir)('skills/handbook');

    expect(record.filePath).toBe(`${ROOT}/skills/handbook/SKILL.md`);
  });
});
