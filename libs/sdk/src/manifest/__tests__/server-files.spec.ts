/** The files `frontmcp build` bundles for a runtime without a file system: what the server's tools and skills name. */
import 'reflect-metadata';

import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { App, FrontMcp, Skill, Tool, ToolContext } from '../../common';
import { declaredIn } from '../../common/utils/caller-dir.utils';
import * as skillFiles from '../../skill/skill-files';
import { bundledWidgetKey } from '../bundled-files';
import { listServerFiles } from '../server-files';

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

  afterEach(() => skillFiles.readSkillFilesWith());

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

    const cdn = { inlineReact: false, hydrate: false };
    const inline = { inlineReact: true, hydrate: false };
    const widgetOf = (tool: string, source: { file: string; exportName?: string }, builds: Array<typeof cdn>) => ({
      tool,
      source,
      builds: builds.map((build) => ({ ...build, key: bundledWidgetKey(ROOT, source, build) })),
    });
    expect(widgets).toEqual([
      widgetOf('sales.chart', template, [cdn, inline]),
      widgetOf('sales.chart_cdn', template, [cdn]),
      widgetOf('sales.chart_page', { ...template, exportName: 'Page' }, [{ inlineReact: false, hydrate: true }]),
      widgetOf('support.chart', { file: './other.widget.jsx' }, [cdn, inline]),
    ]);
  });

  it('reads each skill whole, and says what it does not serve and why one does not load', async () => {
    const disk = { ...skillFiles };
    const read: string[] = [];
    skillFiles.readSkillFilesWith({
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
});
