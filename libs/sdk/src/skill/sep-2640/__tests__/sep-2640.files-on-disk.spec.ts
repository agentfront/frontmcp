/**
 * What a skill's manifest lists can be read, as it is on disk: files of a skill at a path of several segments, text that
 * is not UTF-8, folders without files, and the skill of an external provider.
 */
import 'reflect-metadata';

import { tmpdir } from 'node:os';

import { joinPath, mkdir, mkdtemp, sha256Hex, symlink, writeFile } from '@frontmcp/utils';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, Skill, type FrontMcpLogger, type SkillMetadata } from '../../../common';
import type { Scope } from '../../../scope/scope.instance';
import { skillEntryProblems } from '../../../skill-client';
import { ExternalSkillProviderBase } from '../../providers/external-skill.provider';
import { skillDir } from '../../skill-directory-loader';

const servers: TestFetchServer[] = [];
const scopeOf = (server: TestFetchServer) => server.instance.getScopes()[0] as Scope;

afterEach(async () => {
  for (const server of servers.splice(0)) await scopeOf(server).dispose();
});

async function folderWith(name: string, files: Record<string, string | Buffer>, frontmatter = ''): Promise<string> {
  const dir = joinPath(await mkdtemp(joinPath(tmpdir(), 'files-on-disk-')), name);
  const all = { 'SKILL.md': `---\nname: ${name}\ndescription: Demo\n${frontmatter}---\n\nBody.\n`, ...files };
  for (const [path, content] of Object.entries(all)) {
    await mkdir(joinPath(dir, ...path.split('/').slice(0, -1)), { recursive: true });
    if (!path.endsWith('/')) await writeFile(joinPath(dir, path), content);
  }
  return dir;
}

async function serverWith(...skills: unknown[]) {
  @App({ id: 'desk', name: 'Desk', skills: skills as never })
  class DeskApp {}
  const server = await createTestFetchServer({ info: { name: 'files-on-disk', version: '1.0.0' }, apps: [DeskApp] });
  servers.push(server);
  const call = async (method: string, params: Record<string, unknown>) => {
    const { message } = await rpc20260728(server.handler, method, params);
    return (message.error ? { code: message.error.code } : message.result) as Record<string, never>;
  };
  return {
    server,
    call,
    entryOf: async (uri: string) => (await call('skills/get', { uri }))['skill'] as Entry,
    read: async (uri: string) => ((await call('resources/read', { uri }))['contents'] ?? [])[0] as Content | undefined,
    children: async (uri: string) => {
      const { resources, code } = await call('resources/directory/read', { uri });
      return code ?? (resources as Array<{ name: string; mimeType: string }>).map((child) => child.name);
    },
  };
}

interface Entry {
  uri: string;
  frontmatter: Record<string, unknown>;
  resources: Array<{ uri: string; digest: string; size: number }>;
}
interface Content {
  text?: string;
  blob?: string;
}
const bytesOf = (content: Content | undefined) =>
  content?.blob === undefined ? Buffer.from(content?.text ?? '') : Buffer.from(content.blob, 'base64');

describe('the files of a skill, as its manifest lists them', () => {
  it('are read for a skill at a path of several segments, declared in code or in a folder', async () => {
    const references = joinPath(await folderWith('other', { 'references/limits.md': 'Up to 100.' }), 'references');
    @Skill({
      name: 'refunds',
      description: 'Refunds',
      instructions: 'Refund.',
      skillPath: ['acme', 'billing', 'refunds'],
      resources: { references },
    })
    class RefundsSkill {}
    const folder = await folderWith(
      'invoices',
      { 'assets/deep/a.txt': 'x', LICENSE: 'MIT' },
      'skillPath: [acme, billing, invoices]\n',
    );
    const { entryOf, read, children } = await serverWith(RefundsSkill, await skillDir(folder));

    for (const name of ['refunds', 'invoices']) {
      const entry = await entryOf(`skill://acme/billing/${name}/SKILL.md`);
      expect(entry.resources.length).toBeGreaterThan(1);
      for (const file of entry.resources) {
        expect(`sha256:${sha256Hex(bytesOf(await read(file.uri)))}`).toBe(file.digest);
      }
    }
    expect(await children('skill://acme/billing/invoices/assets/deep')).toEqual(['a.txt']);
    expect(await read('skill://acme/billing/none/LICENSE')).toBeUndefined();
  });

  it('go to the skill with the longest path, when one skill is at a path below another', async () => {
    @Skill({ name: 'outer', description: 'Outer', instructions: 'Outer.' })
    class OuterSkill {}
    const folder = await folderWith('inner', { 'notes.txt': 'inner notes' }, 'skillPath: [outer, inner]\n');
    const { read } = await serverWith(OuterSkill, await skillDir(folder));

    expect(await read('skill://outer/inner/notes.txt')).toMatchObject({ text: 'inner notes' });
  });

  it('leave out what lies below the path of another skill, with one warning that names both', async () => {
    const outer = await folderWith('root', { 'child/guide.txt': 'of root', 'child/own.txt': 'x', 'children.txt': 'y' });
    const inner = await folderWith('child', { 'guide.txt': 'of child' }, 'skillPath: [root, child]\n');
    const { server, entryOf, read, children } = await serverWith(await skillDir(outer), await skillDir(inner));
    const warn = jest.spyOn(scopeOf(server).logger as FrontMcpLogger, 'warn');

    const entries = [await entryOf('skill://root/SKILL.md'), await entryOf('skill://root/child/SKILL.md')];
    await entryOf('skill://root/SKILL.md');

    expect(entries.map(({ resources }) => resources.map(({ uri }) => uri))).toEqual([
      ['skill://root/SKILL.md', 'skill://root/children.txt'],
      ['skill://root/child/SKILL.md', 'skill://root/child/guide.txt'],
    ]);
    for (const { uri, digest } of entries.flatMap(({ resources }) => resources)) {
      expect(`sha256:${sha256Hex(bytesOf(await read(uri)))}`).toBe(digest);
    }
    expect(await children('skill://root')).toEqual(['SKILL.md', 'children.txt']);
    const warnings = warn.mock.calls.map(([text]) => String(text)).filter((text) => text.includes('without its files'));
    expect(warnings).toEqual([expect.stringMatching(/"root".*skill:\/\/root\/child.*"child"/)]);
  });

  it('are the bytes on disk, also for text that is not UTF-8', async () => {
    const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9]);
    const withBom = Buffer.from([0xef, 0xbb, 0xbf, 0x61]);
    const folder = await folderWith('deploy', { 'docs/latin.txt': latin, 'docs/bom.txt': withBom });
    const { entryOf, read } = await serverWith(await skillDir(folder));
    const { resources } = await entryOf('skill://deploy/SKILL.md');

    for (const [name, bytes] of [
      ['latin', latin],
      ['bom', withBom],
    ] as const) {
      const uri = `skill://deploy/docs/${name}.txt`;
      expect(resources).toContainEqual({ uri, digest: `sha256:${sha256Hex(bytes)}`, size: bytes.length });
      expect(bytesOf(await read(uri))).toEqual(bytes);
    }
    expect(await read('skill://deploy/docs/latin.txt')).not.toHaveProperty('text');
  });

  it('stand in folders, and one without files answers an empty page', async () => {
    const folder = await folderWith('deploy', { 'templates/': '', 'assets/empty/': '', 'docs/a.md': 'a' });
    const { children } = await serverWith(await skillDir(folder));

    expect(await children('skill://deploy')).toEqual(['SKILL.md', 'assets', 'docs', 'templates']);
    expect(await children('skill://deploy/templates')).toEqual([]);
    expect(await children('skill://deploy/assets')).toEqual(['empty']);
    expect(await children('skill://deploy/missing')).toBe(-32602);
    expect(await children('skill://deploy/docs/a.md')).toBe(-32602);
  });

  it.each([
    ['without files', {}],
    ['with files', { '.private/a.sh': 'a' }],
  ])('leave out a resource folder that is a link to a hidden folder %s', async (_name, files) => {
    const folder = await folderWith('deploy', { '.private/': '', 'docs/a.md': 'a', ...files });
    await symlink('.private', joinPath(folder, 'scripts'));
    const { entryOf, children } = await serverWith(await skillDir(folder));

    expect(await children('skill://deploy')).toEqual(['SKILL.md', 'docs']);
    expect(await children('skill://deploy/scripts')).toBe(-32602);
    expect((await entryOf('skill://deploy/SKILL.md')).resources).toHaveLength(2);
  });

  it('are the SKILL.md alone for a skill of an external provider', async () => {
    const content = { id: 'shared', name: 'shared', description: 'Shared', instructions: 'Do it.', tools: [] };
    class SharedProvider extends ExternalSkillProviderBase {
      protected async initializeExternal() {}
      protected async fetchSkill(id: string) {
        return id === 'shared' ? content : null;
      }
      protected async fetchSkills() {
        return [content];
      }
      protected async searchExternal() {
        return [];
      }
      protected async upsertSkill() {}
      protected async deleteSkill() {}
      protected async disposeExternal() {}
      protected async countExternal() {
        return 1;
      }
      protected async existsExternal(id: string) {
        return id === 'shared';
      }
    }
    @Skill({ name: 'own', description: 'Own', instructions: 'Own.' })
    class OwnSkill {}
    const { server, children } = await serverWith(OwnSkill);
    scopeOf(server).skills.setExternalProvider(new SharedProvider({ mode: 'read-only' }));

    expect(await children('skill://shared')).toEqual(['SKILL.md']);
    expect(await children('skill://shared/docs')).toBe(-32602);
    expect(await children('skill://unknown')).toBe(-32602);
  });
});

describe('the frontmatter of a skill', () => {
  it('keeps a date as the text it is', async () => {
    const { entryOf } = await serverWith(await skillDir(await folderWith('dated', {}, 'updated: 2026-01-01\n')));

    expect((await entryOf('skill://dated/SKILL.md')).frontmatter).toMatchObject({ updated: '2026-01-01' });
  });

  it('that hosts refuse is served with one warning that says why', async () => {
    const { server, entryOf } = await serverWith(
      await skillDir(await folderWith('numbered', {}, 'metadata:\n  version: 1.0\n')),
    );
    const warn = jest.spyOn(scopeOf(server).logger as FrontMcpLogger, 'warn');

    const entry = await entryOf('skill://numbered/SKILL.md');
    await entryOf('skill://numbered/SKILL.md');

    expect(skillEntryProblems(entry)).toEqual(['frontmatter metadata must map strings to strings']);
    expect(warn.mock.calls.filter(([text]) => String(text).includes('must map strings to strings'))).toHaveLength(1);
  });
});

describe('two skills at one skill:// path', () => {
  it('stop the start, which names both', async () => {
    @Skill({ id: 'one', name: 'runbook', description: 'First', instructions: '1' })
    class FirstSkill {}
    @Skill({ id: 'two', name: 'runbook', description: 'Second', instructions: '2' })
    class SecondSkill {}

    await expect(serverWith(FirstSkill, SecondSkill)).rejects.toThrow(/"one" and "two" are both at skill:\/\/runbook/);
  });

  const elsewhere = process.platform === 'linux' ? 'darwin' : 'linux';
  it.each<[string, Partial<SkillMetadata>, Partial<SkillMetadata>]>([
    ['one is for HTTP only', { visibility: 'http' }, { visibility: 'mcp' }],
    [
      'one is for another system',
      { availableWhen: { os: [elsewhere] } },
      { availableWhen: { os: [process.platform] } },
    ],
  ])('start when MCP serves one of them alone: %s', async (_name, first, second) => {
    @Skill({ id: 'one', name: 'runbook', description: 'First', instructions: '1', ...first })
    class FirstSkill {}
    @Skill({ id: 'two', name: 'runbook', description: 'Second', instructions: '2', ...second })
    class SecondSkill {}

    const { entryOf, read } = await serverWith(FirstSkill, SecondSkill);

    expect((await entryOf('skill://runbook/SKILL.md')).frontmatter).toMatchObject({ description: 'Second' });
    expect((await read('skill://runbook/SKILL.md'))?.text).toContain('Second');
  });

  it('are one served and one not, when a skill registered at run time takes the path of one declared in code', async () => {
    @Skill({ id: 'one', name: 'runbook', description: 'First', instructions: '1' })
    class FirstSkill {}
    const { server, read, call } = await serverWith(FirstSkill);
    const uri = 'skill://runbook/SKILL.md';
    const { skills } = scopeOf(server);
    const contentOf = (id: string) => ({ id, name: 'runbook', description: `At ${id}`, instructions: '2', tools: [] });
    const descriptions = async () => {
      const { skills: listed } = (await call('skills/list', {})) as unknown as { skills: Entry[] };
      const { resources } = (await call('resources/list', {})) as unknown as {
        resources: Array<Record<string, string>>;
      };
      const ofResource = resources.filter((resource) => resource['uri'] === uri).map(({ description }) => description);
      return [listed.map(({ frontmatter }) => frontmatter['description']), ofResource];
    };

    await skills.registerSkillContent(contentOf('two'));
    expect(await descriptions()).toEqual([['At two'], ['At two']]);
    expect((await read(uri))?.text).toContain('At two');
    await expect(skills.registerSkillContent(contentOf('three'))).rejects.toThrow('"two" and "three" are both at');

    await skills.unregisterSkill('two');
    expect(await descriptions()).toEqual([['First'], ['First']]);
    expect((await read(uri))?.text).toContain('First');
  });
});
