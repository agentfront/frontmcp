/** The files `frontmcp build` bundles for a runtime without a file system: what the server's tools and skills name. */
import 'reflect-metadata';

import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { App, FrontMcp, Skill, Tool, ToolContext } from '../../common';
import { declaredIn } from '../../common/utils/caller-dir.utils';
import { readSkillFilesWith, skillFiles } from '../../skill/skill-files';
import { listServerFiles } from '../build-manifest';
import { bundledWidgetKey } from '../bundled-files';
import { pathInWorker } from '../server-files';

const ROOT = '/frontmcp-project';

type Ui = NonNullable<Parameters<typeof Tool>[0]['ui']>;

function toolWith(name: string, ui?: Ui) {
  @Tool({ name, description: name, inputSchema: {}, ui })
  class WidgetTool extends ToolContext {
    async execute() {
      return {};
    }
  }
  return WidgetTool;
}

function serverOf(apps: Parameters<typeof FrontMcp>[0]['apps']) {
  @FrontMcp({ info: { name: 'files', version: '1.0.0' }, apps, serve: false })
  class Server {}
  return Server;
}

describe('listServerFiles', () => {
  let dir: string;

  beforeAll(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'server-files-')));
    await mkdir(join(dir, 'references'));
    await writeFile(join(dir, 'review.md'), 'Read the diff.');
    await writeFile(join(dir, 'references', 'checklist.md'), 'Tests?');
    await writeFile(join(dir, 'private.md'), 'Not of the skill.');
    await symlink('../private.md', join(dir, 'references', 'linked.md'));
  });

  afterEach(() => readSkillFilesWith());

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('names each file widget by its tool, with the ways its page is built', async () => {
    const template = { file: './chart.widget.tsx' };
    @App({
      id: 'sales',
      name: 'sales',
      tools: [
        toolWith('chart', { template }),
        toolWith('chart_cdn', { template, resourceMode: 'cdn' }),
        toolWith('chart_page', { template: { ...template, exportName: 'Page' }, servingMode: 'static', hydrate: true }),
        toolWith('elsewhere', { template, servingMode: 'custom-url', customWidgetUrl: 'https://cdn.example.com/w' }),
        toolWith('markup', { template: '<p>no file</p>' }),
        toolWith('plain'),
      ],
    })
    class SalesApp {}
    @App({ id: 'support', name: 'support', tools: [toolWith('chart', { template: { file: './other.widget.jsx' } })] })
    class SupportApp {}

    const { widgets } = await listServerFiles(serverOf([SalesApp, SupportApp]), ROOT);

    const cdn = { inlineReact: false, hydrate: false, transformOnly: false };
    const inline = { ...cdn, inlineReact: true };
    const widgetOf = (tool: string, source: { file: string; exportName?: string }, builds: Array<typeof cdn>) => ({
      namedBy: `tool "${tool}"`,
      source,
      builds: builds.map((build) => ({ ...build, key: bundledWidgetKey(ROOT, source, build) })),
    });
    expect(widgets).toEqual([
      widgetOf('sales.chart', template, [cdn, inline]),
      widgetOf('sales.chart_cdn', template, [cdn]),
      widgetOf('sales.chart_page', { ...template, exportName: 'Page' }, [{ ...cdn, hydrate: true }]),
      widgetOf('support.chart', { file: './other.widget.jsx' }, [cdn, inline]),
    ]);
  });

  it('names each auth.ui page, from the folder of the @FrontMcp() or @App() that declares it', async () => {
    const page = { inlineReact: false, hydrate: false, transformOnly: true };
    const pageOf = (slot: string, file: string) => ({
      namedBy: `auth.ui page "${slot}"`,
      source: { file },
      builds: [{ ...page, key: bundledWidgetKey(ROOT, { file }, page) }],
    });
    const local = { mode: 'local' as const };
    @(declaredIn(`${ROOT}/src/desk`, App)({ id: 'desk', name: 'desk', auth: { ...local, ui: { login: './in.tsx' } } }))
    class DeskApp {}
    @(declaredIn(
      `${ROOT}/src`,
      FrontMcp,
    )({
      info: { name: 'files', version: '1.0.0' },
      apps: [DeskApp],
      auth: { ...local, ui: { login: './auth/login.tsx', consent: '/elsewhere/consent.tsx' } },
      serve: false,
    }))
    class Server {}
    @(declaredIn(
      `${ROOT}/src`,
      FrontMcp,
    )({ info: { name: 'split', version: '1.0.0' }, apps: [DeskApp], splitByApp: true, serve: false }))
    class SplitServer {}

    expect((await listServerFiles(Server, ROOT)).widgets).toEqual([
      pageOf('login', `${ROOT}/src/auth/login.tsx`),
      pageOf('consent', '/elsewhere/consent.tsx'),
    ]);
    expect((await listServerFiles(SplitServer, ROOT)).widgets).toEqual([pageOf('login', `${ROOT}/src/desk/in.tsx`)]);
  });

  it('reads each skill whole, and says what it does not serve and why one does not load', async () => {
    const disk = { ...skillFiles };
    const read: string[] = [];
    readSkillFilesWith({
      ...disk,
      readFile: (path, encoding) => (read.push(path.slice(dir.length + 1)), disk.readFile(path, encoding)),
      readFileBuffer: (path) => (read.push(path.slice(dir.length + 1)), disk.readFileBuffer(path)),
    });
    @(declaredIn(
      dir,
      Skill,
    )({
      name: 'review',
      description: 'Review',
      instructions: { file: './review.md' },
      resources: { references: './references' },
      hideFromDiscovery: true,
    }))
    class ReviewSkill {}
    @(declaredIn(dir, Skill)({ name: 'lost', description: 'Lost', instructions: { file: './lost.md' } }))
    class LostSkill {}
    @App({ id: 'desk', name: 'desk', skills: [ReviewSkill, LostSkill] })
    class DeskApp {}
    const asked: string[] = [];

    const { skills } = await listServerFiles(serverOf([DeskApp]), ROOT, (skill) => asked.push(skill));

    expect(asked.sort()).toEqual(['desk:lost', 'desk:review']);
    expect(skills).toEqual(
      expect.arrayContaining([
        { skill: 'desk:review', notServed: ['references/linked.md'] },
        { skill: 'desk:lost', notServed: [], error: expect.stringContaining('ENOENT') },
      ]),
    );
    expect([...new Set(read)].sort()).toEqual([
      'lost.md',
      'references/checklist.md',
      'references/linked.md',
      'review.md',
    ]);
  });

  it('says that a skill was not read when the URL of its text does not answer with it', async () => {
    const answer = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 503 }));
    const url = 'https://docs.example.com/skills/style.md?key=of-the-reader';
    @(declaredIn(dir, Skill)({ name: 'style', description: 'Style', instructions: { url } }))
    class StyleSkill {}
    @App({ id: 'desk', name: 'desk', skills: [StyleSkill] })
    class DeskApp {}

    const { skills } = await listServerFiles(serverOf([DeskApp]), ROOT, () => undefined);
    answer.mockRestore();

    expect(skills).toEqual([
      { skill: 'desk:style', notServed: [], unreachableUrl: 'https://docs.example.com/skills/style.md' },
    ]);
  });

  it('lists no skill for a caller that does not ask for them', async () => {
    @(declaredIn(dir, Skill)({ name: 'review', description: 'Review', instructions: { file: './review.md' } }))
    class ReviewSkill {}
    @App({ id: 'desk', name: 'desk', skills: [ReviewSkill] })
    class DeskApp {}

    expect((await listServerFiles(serverOf([DeskApp]), ROOT)).skills).toEqual([]);
  });

  it('gives a path of Windows as the Worker asks for it', () => {
    expect(pathInWorker('C:\\frontmcp-project\\src\\a.tsx', true)).toBe(`${ROOT}/src/a.tsx`);
    expect(pathInWorker('.\\src\\a.tsx', true)).toBe('./src/a.tsx');
    expect(pathInWorker(`${ROOT}/src/a\\b.tsx`, false)).toBe(`${ROOT}/src/a\\b.tsx`);
  });
});
