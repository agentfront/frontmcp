/**
 * The same skill folders served by FrontMCP and by the official MCP server package, each in a process of its own, and
 * read by FrontMCP's skills client and by the official one, which are independent of each other.
 */
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';

import { McpStatelessClient, SkillsExtensionClient } from '@frontmcp/sdk';
import { TestServer } from '@frontmcp/testing';

const LATIN_1 = Buffer.from([0x63, 0x61, 0x66, 0xe9]);
/** Above 16 MiB once it is base64 in an answer. */
const MODEL = Buffer.alloc(13 * 1024 * 1024, 7);

const FILES: Record<string, string | Buffer> = {
  'deploy/SKILL.md': '---\nname: deploy\ndescription: Deploy the app\nupdated: 2026-01-01\n---\n\nDeploy it.\n',
  'deploy/docs/Q&A.md': 'Questions',
  'deploy/docs/latin.txt': LATIN_1,
  'deploy/assets/model.bin': MODEL,
  'deploy/.settings': 'not published',
  'deploy/docs/.drafts/a.md': 'not published',
  'acme/billing/refunds/SKILL.md':
    '---\nname: refunds\ndescription: Refunds\nskillPath: [acme, billing, refunds]\n---\n\nRefund.\n',
  'acme/billing/refunds/references/limits.md': 'Up to 100.',
};
const PUBLISHED = Object.keys(FILES)
  .filter((path) => !path.split('/').some((name) => name.startsWith('.')))
  .map((path) => `skill://${path}`)
  .sort();

let folders: string;
const servers: Record<string, TestServer> = {};

beforeAll(async () => {
  folders = await mkdtemp(join(tmpdir(), 'skill-folders-'));
  for (const [path, content] of Object.entries(FILES)) {
    await mkdir(dirname(join(folders, path)), { recursive: true });
    await writeFile(join(folders, path), content);
  }
  await mkdir(join(folders, 'deploy/templates'));
  const start = (main: string, healthCheckPath?: string) =>
    TestServer.start({
      command: `npx tsx apps/e2e/demo-e2e-skills/src/${main}`,
      project: 'demo-e2e-skills',
      port: 0,
      startupTimeout: 60_000,
      env: { SKILL_FOLDERS: folders },
      ...(healthCheckPath && { healthCheckPath }),
    });
  servers['FrontMCP'] = await start('main-skill-folders.ts');
  servers['the official server'] = await start('official-server/main.ts', '/');
}, 150_000);

afterAll(async () => {
  for (const server of Object.values(servers)) await server.stop();
  await rm(folders, { recursive: true, force: true });
});

const decoded = (uris: string[]) => uris.map(decodeURIComponent).sort();
const contentOf = (uri: string) => Buffer.from(FILES[decodeURIComponent(uri).slice('skill://'.length)]);

async function frontMcpClient(baseUrl: string) {
  const client = new McpStatelessClient({ url: `${baseUrl}/` });
  const { capabilities } = await client.discover();
  return new SkillsExtensionClient({
    request: (method, params, options) => client.request(method, params, options),
    capabilities: () => capabilities as { extensions?: Record<string, unknown> },
  });
}

describe.each(['FrontMCP', 'the official server'])('skill folders served by %s', (name) => {
  it('are listed, read and checked by the FrontMCP client, without the files whose names begin with a dot', async () => {
    const client = await frontMcpClient(servers[name].info.baseUrl);
    const { skills } = await client.list();
    const files = skills.flatMap((skill) => (skill.resources === 'dynamic' ? [] : skill.resources));

    expect(decoded(files.map(({ uri }) => uri))).toEqual(PUBLISHED);
    for (const skill of skills) {
      for (const { uri } of skill.resources === 'dynamic' ? [] : skill.resources) {
        const read = await client.read(skill, uri);
        expect({ uri, verified: read.verified, equal: contentOf(uri).equals(read.bytes) }).toEqual({
          uri,
          verified: true,
          equal: true,
        });
      }
    }
  });

  it('answer a folder without files with an empty page', async () => {
    const client = await frontMcpClient(servers[name].info.baseUrl);

    expect((await client.readDirectory('skill://deploy')).map((child) => child.name)).toEqual([
      'SKILL.md',
      'assets',
      'docs',
      'templates',
    ]);
    expect(await client.readDirectory('skill://deploy/templates')).toEqual([]);
  });

  it('hand out no file whose name begins with a dot', async () => {
    const client = new McpStatelessClient({ url: `${servers[name].info.baseUrl}/` });

    for (const path of ['.settings', '%2Esettings', 'docs/.drafts/a.md']) {
      await expect(client.readResource(`skill://deploy/${path}`)).rejects.toMatchObject({ code: -32602 });
    }
  });
});

// root reads a file whatever its mode
const itUnlessRoot = process.getuid?.() === 0 ? it.skip : it;

itUnlessRoot('a skill with a file that FrontMCP cannot read is not listed, and skills/get answers -32603', async () => {
  const path = 'acme/billing/refunds/references/limits.md';
  const file = join(folders, path);
  const client = await frontMcpClient(servers['FrontMCP'].info.baseUrl);
  const uris = async () => (await client.list()).skills.map((skill) => skill.uri).sort();
  const uri = 'skill://acme/billing/refunds/SKILL.md';
  // New content, so that the server reads the file again
  await writeFile(file, 'Up to 200, for now.');
  await chmod(file, 0o000);
  try {
    expect(await uris()).toEqual(['skill://deploy/SKILL.md']);
    await expect(client.get(uri)).rejects.toMatchObject({ code: -32603 });
  } finally {
    await chmod(file, 0o600);
    await writeFile(file, FILES[path]);
  }
  expect(await uris()).toEqual([uri, 'skill://deploy/SKILL.md']);
});

it('a skill is served without a hidden folder behind a link, and without files that another skill has', async () => {
  const root = await mkdtemp(join(tmpdir(), 'skill-folders-'));
  const files = {
    'deploy/SKILL.md': '---\nname: deploy\ndescription: Deploy the app\n---\n\nDeploy it.\n',
    'deploy/.private/notes.sh': 'not published',
    'deploy/references/refunds/old.md': 'Another skill is served here',
    'deploy/references/rules.md': 'Rules',
    'acme/billing/refunds/SKILL.md':
      '---\nname: refunds\ndescription: Refunds\nskillPath: [deploy, references, refunds]\n---\n\nRefund.\n',
  };
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  await symlink(join(root, 'deploy/.private'), join(root, 'deploy/scripts'));
  const server = await TestServer.start({
    command: 'npx tsx apps/e2e/demo-e2e-skills/src/main-skill-folders.ts',
    project: 'demo-e2e-skills',
    port: 0,
    startupTimeout: 20_000,
    env: { SKILL_FOLDERS: root },
  });
  try {
    const { skills } = await (await frontMcpClient(server.info.baseUrl)).list();
    const listed = skills.flatMap(({ resources }) => (resources === 'dynamic' ? [] : resources));

    expect(decoded(listed.map(({ uri }) => uri))).toEqual([
      'skill://deploy/SKILL.md',
      'skill://deploy/references/refunds/SKILL.md',
      'skill://deploy/references/rules.md',
    ]);
    const client = new McpStatelessClient({ url: `${server.info.baseUrl}/` });
    await expect(client.readResource('skill://deploy/scripts/notes.sh')).rejects.toMatchObject({ code: -32602 });
  } finally {
    await server.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 40_000);

it('a bundle whose root is / serves its skill files', async () => {
  const server = await TestServer.start({
    command: 'npx tsx apps/e2e/demo-e2e-skills/src/main-bundled-skills.ts',
    project: 'demo-e2e-skills',
    port: 0,
    startupTimeout: 20_000,
  });
  try {
    const client = await frontMcpClient(server.info.baseUrl);
    const read = await client.read(await client.get('skill://deploy/SKILL.md'), 'skill://deploy/references/limits.md');
    expect([read.verified, Buffer.from(read.bytes).toString()]).toEqual([true, 'Up to 100.']);
  } finally {
    await server.stop();
  }
}, 40_000);

it('skill folders served by FrontMCP are listed, read and checked by the official client', async () => {
  const client = new Client({ name: 'peer', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${servers['FrontMCP'].info.baseUrl}/`)));
  try {
    const skills = new SkillsClient(client);
    const { skills: listed } = await skills.list();
    const files = listed.flatMap((skill) => (skill.resources === 'dynamic' ? [] : skill.resources));

    expect(decoded(files.map(({ uri }) => uri))).toEqual(PUBLISHED);
    for (const skill of listed) {
      for (const { uri } of skill.resources === 'dynamic' ? [] : skill.resources) {
        const read = await skills.read(skill, uri);
        expect([uri, read.verified, contentOf(uri).equals(read.bytes)]).toEqual([uri, true, true]);
      }
    }
  } finally {
    await client.close();
  }
});
