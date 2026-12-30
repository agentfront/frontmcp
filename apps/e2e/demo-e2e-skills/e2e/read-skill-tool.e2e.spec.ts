/**
 * `skillsConfig: { tool: true }`: the `read_skill` tool serves a server's skills to an app that only gives its model
 * tools. Each caller reads the names of its own skills in the tool's description, and reads what `resources/read` of
 * the same `skill://` file gives it. Over HTTP with both protocol revisions, with and without `skill://` resources, and
 * over stdio.
 */
import { join } from 'node:path';

import {
  expect,
  McpClient,
  McpStdioClientTransport,
  McpTestClient,
  MockOAuthServer,
  TestServer,
  TestTokenFactory,
} from '@frontmcp/testing';

const LIST_CHANGED = 'notifications/tools/list_changed';
const OVEN_TEXT = '200 degrees, with steam for the first five minutes.';
const PROTOCOLS = ['2025-06-18', '2026-07-28'];

let mockOAuth: MockOAuthServer;
let tokenFactory: TestTokenFactory;

beforeAll(async () => {
  tokenFactory = new TestTokenFactory({ issuer: 'http://localhost', audience: 'frontmcp-test' });
  mockOAuth = new MockOAuthServer(tokenFactory, { debug: false });
  const { issuer, port } = await mockOAuth.start();
  await mockOAuth.stop();
  tokenFactory = new TestTokenFactory({ issuer, audience: issuer });
  mockOAuth = new MockOAuthServer(tokenFactory, { debug: false, port });
  await mockOAuth.start();
});

afterAll(() => mockOAuth?.stop());

function startBakery(env: Record<string, string> = {}): Promise<TestServer> {
  const { baseUrl, issuer } = mockOAuth.info;
  return TestServer.start({
    command: 'npx tsx apps/e2e/demo-e2e-skills/src/main-read-skill.ts',
    project: 'demo-e2e-skills',
    env: { IDP_PROVIDER_URL: baseUrl, IDP_EXPECTED_AUDIENCE: issuer, ...env },
    startupTimeout: 30_000,
    debug: false,
  });
}

describe.each(['on', 'off'])('read_skill over HTTP, with skill:// resources %s', (resources) => {
  let server: TestServer;
  const clients: McpTestClient[] = [];

  beforeAll(async () => {
    server = await startBakery({ SKILL_RESOURCES: resources });
  }, 60_000);

  afterAll(async () => {
    for (const client of clients) await client.disconnect();
    await server?.stop();
  });

  async function connect(role: string, protocol: string): Promise<McpTestClient> {
    const token = await tokenFactory.createTestToken({ sub: role, claims: { roles: [role] } });
    const client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      auth: { token },
    })
      .withProtocolVersion(protocol)
      .buildAndConnect();
    clients.push(client);
    return client;
  }

  const descriptionFor = async (client: McpTestClient) =>
    (await client.tools.list()).find(({ name }) => name === 'read_skill')?.description ?? '';
  const read = async (client: McpTestClient, name: string, file?: string) =>
    (await client.tools.call('read_skill', { name, ...(file !== undefined && { file }) })).text() ?? '';

  describe.each(PROTOCOLS)('protocol %s', (protocol) => {
    it('names the skills of each caller in the description, and points the instructions to the tool', async () => {
      const [baker, admin] = [await connect('baker', protocol), await connect('admin', protocol)];

      expect(await descriptionFor(baker)).toContain('- **bake-croissants**: How this bakery makes croissants');
      expect(await descriptionFor(baker)).not.toContain('price-list');
      expect(await descriptionFor(admin)).toContain('- **price-list**: What each cake costs us');
      expect(baker.instructions).toContain('read the one that fits it with the `read_skill` tool');
    });

    it('reads a skill, then the page it links to', async () => {
      const baker = await connect('baker', protocol);

      expect(await read(baker, 'bake-croissants')).toContain('[oven](references/oven.md)');
      expect(await read(baker, 'bake-croissants', 'references/oven.md')).toContain(OVEN_TEXT);
      expect(await read(baker, 'acme/billing/refunds', 'references/limits.md')).toContain('Up to 100');
      const image = await baker.tools.call('read_skill', { name: 'bake-croissants', file: 'assets/shape.png' });
      expect(image.raw.content).toEqual([expect.objectContaining({ type: 'image', mimeType: 'image/png' })]);
    });

    it('refuses a skill the caller may not read as one that does not exist', async () => {
      const [baker, admin] = [await connect('baker', protocol), await connect('admin', protocol)];
      const forbidden = await baker.tools.call('read_skill', { name: 'price-list' });
      const unknown = await read(baker, 'price-lisp');

      expect(forbidden).toBeError();
      expect(forbidden.text()).toBe(unknown.replace('price-lisp', 'price-list'));
      expect(unknown).not.toContain('What each cake costs us');
      expect(await read(admin, 'price-list')).toContain('The flour of one cake costs 1.');
    });

    it.each([
      '../refunds/limits.md',
      '%2e%2e/refunds/limits.md',
      '..%2frefunds%2flimits.md',
      '/etc/hosts',
      'references',
      '__proto__',
      'x/price-list/SKILL.md',
    ])('serves no file outside the skill (%s)', async (file) => {
      const answer = await (
        await connect('admin', protocol)
      ).tools.call('read_skill', { name: 'bake-croissants', file });

      expect(answer).toBeError();
      expect(answer.text()).toContain('The skill "bake-croissants" has no file');
      expect(answer.text()).not.toMatch(/Up to 100|localhost|flour/);
    });
  });

  it('names a skill written at runtime, and says that the tool list changed', async () => {
    const baker = await connect('baker', '2025-06-18');
    const changes = () => baker.notifications.collect().received.filter(({ method }) => method === LIST_CHANGED).length;
    const before = changes();
    expect(await descriptionFor(baker)).not.toContain('rye-bread');

    await baker.tools.call('write-skill', { name: 'rye-bread' });

    const deadline = Date.now() + 10_000;
    while (changes() <= before) {
      if (Date.now() > deadline) throw new Error(`no ${LIST_CHANGED} after the new skill`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(await descriptionFor(baker)).toContain('- **rye-bread**: How to make rye-bread');
    expect(await read(baker, 'rye-bread')).toContain('Knead.');
  });
});

describe('the files of a skill with a nested path', () => {
  it('are read as skill:// resources', async () => {
    const server = await startBakery();
    const token = await tokenFactory.createTestToken({ sub: 'baker' });
    const client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      auth: { token },
    }).buildAndConnect();
    try {
      const limits = await client.resources.read('skill://acme/billing/refunds/references/limits.md');

      expect(limits).toBeSuccessful();
      expect(limits.text()).toContain('Up to 100');
    } finally {
      await client.disconnect();
      await server.stop();
    }
  });
});

describe('a server with a read_skill tool of its own', () => {
  it('does not start with the option on, and says why', async () => {
    await expect(startBakery({ OWN_READ_SKILL_TOOL: '1' })).rejects.toThrow(
      /skillsConfig\.tool adds a tool named "read_skill"/,
    );
  });
});

describe('read_skill over stdio', () => {
  it('lists, reads and refuses as over HTTP', async () => {
    const transport = new McpStdioClientTransport({
      command: 'npx',
      args: ['tsx', join(__dirname, '../src/stdio-read-skill.ts')],
      cwd: join(__dirname, '..'),
    });
    const client = new McpClient({ name: 'read-skill-stdio', version: '1.0.0' }, { capabilities: {} });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      const description = tools.find(({ name }) => name === 'read_skill')?.description;
      const read = async (args: Record<string, unknown>) =>
        JSON.stringify(await client.callTool({ name: 'read_skill', arguments: args }));

      expect(description).toContain('**bake-croissants**');
      expect(description).not.toContain('price-list');
      expect(await read({ name: 'bake-croissants', file: 'references/oven.md' })).toContain(OVEN_TEXT);
      expect(await read({ name: 'price-list' })).toContain('No skill is named');
    } finally {
      await client.close();
    }
  });
});
