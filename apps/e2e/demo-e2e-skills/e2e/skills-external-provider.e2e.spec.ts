/** Registered skills on a server with a read-only external provider are served only at their own paths. */
import { expect, McpTestClient, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';

const RUNBOOK_TEXT = 'RUNBOOK-STEPS';
const PLAYBOOK_TEXT = 'PLAYBOOK-STEPS';
/** A `skill://` read the caller may not have answers as an unknown skill does (SEP-2640: invalid params). */
const NOT_SERVED = -32602;

let reqId = 7000;

describe('Skills with a read-only external provider E2E', () => {
  let mockOAuth: MockOAuthServer;
  let tokenFactory: TestTokenFactory;
  let server: TestServer;

  beforeAll(async () => {
    tokenFactory = new TestTokenFactory({ issuer: 'http://localhost', audience: 'frontmcp-test' });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false });
    const info = await mockOAuth.start();
    await mockOAuth.stop();

    tokenFactory = new TestTokenFactory({ issuer: info.issuer, audience: info.issuer });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false, port: info.port });
    const finalInfo = await mockOAuth.start();

    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-skills/src/main.ts',
      env: {
        AUTHORITIES_MODE: '1',
        SKILLS_EXTERNAL_PROVIDER: '1',
        IDP_PROVIDER_URL: finalInfo.baseUrl,
        IDP_EXPECTED_AUDIENCE: finalInfo.issuer,
      },
      startupTimeout: 30000,
      debug: false,
    });
  }, 60000);

  afterAll(async () => {
    if (server) await server.stop();
    if (mockOAuth) await mockOAuth.stop();
  });

  async function connectWithRoles(roles: string[]): Promise<McpTestClient> {
    const token = await tokenFactory.createTestToken({ sub: roles.join('-') || 'user', claims: { roles } });
    return McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      auth: { token },
    }).buildAndConnect();
  }

  async function read(client: McpTestClient, uri: string) {
    const res = await client.raw.request({ jsonrpc: '2.0', id: reqId++, method: 'resources/read', params: { uri } });
    const text = (res.result as { contents?: Array<{ text?: string }> } | undefined)?.contents?.[0]?.text;
    return { error: res.error, text: text ?? '' };
  }

  async function listedUris(client: McpTestClient): Promise<string[]> {
    const res = await client.raw.request({ jsonrpc: '2.0', id: reqId++, method: 'skills/list', params: {} });
    expect(res.error).toBeUndefined();
    return (res.result as { skills: Array<{ uri: string }> }).skills.map((entry) => entry.uri);
  }

  async function getSkill(client: McpTestClient, uri: string) {
    return client.raw.request({ jsonrpc: '2.0', id: reqId++, method: 'skills/get', params: { uri } });
  }

  it('denies the gated skill at its own path and reads it for an admin', async () => {
    const viewer = await connectWithRoles(['viewer']);
    const admin = await connectWithRoles(['admin']);
    expect((await read(viewer, 'skill://ops/runbook/SKILL.md')).error?.code).toBe(NOT_SERVED);
    expect((await read(admin, 'skill://ops/runbook/SKILL.md')).text).toContain(RUNBOOK_TEXT);
    expect((await read(viewer, 'skill://ops/playbook/SKILL.md')).error?.code).toBe(NOT_SERVED);
    await viewer.disconnect();
    await admin.disconnect();
  });

  it.each([
    ['runbook', RUNBOOK_TEXT],
    ['playbook', PLAYBOOK_TEXT],
  ])('does not serve %s at skill://<name>/SKILL.md', async (name, text) => {
    for (const roles of [['viewer'], ['admin']]) {
      const client = await connectWithRoles(roles);
      const res = await read(client, `skill://${name}/SKILL.md`);
      expect(res.text).not.toContain(text);
      expect(res.error?.code).toBe(NOT_SERVED);
      await client.disconnect();
    }
  });

  it.each(['runbook', 'playbook'])('answers skills/get for %s by name as for an unknown skill', async (name) => {
    const viewer = await connectWithRoles(['viewer']);
    const unknown = await getSkill(viewer, 'skill://no-such-skill/SKILL.md');
    const res = await getSkill(viewer, `skill://${name}/SKILL.md`);
    expect(res.result).toBeUndefined();
    expect(res.error?.code).toBe(unknown.error?.code);
    await viewer.disconnect();
  });

  it('lists registered skills in skills/list only at their own paths', async () => {
    for (const roles of [['viewer'], ['admin']]) {
      const client = await connectWithRoles(roles);
      const uris = await listedUris(client);
      expect(uris).toContain('skill://shared-notes/SKILL.md');
      for (const name of ['runbook', 'runbook_1', 'playbook', 'playbook_1']) {
        expect(uris).not.toContain(`skill://${name}/SKILL.md`);
      }
      await client.disconnect();
    }
  });

  it("still serves the provider's own skill", async () => {
    const viewer = await connectWithRoles(['viewer']);
    expect((await read(viewer, 'skill://shared-notes/SKILL.md')).text).toContain('SHARED-NOTES');
    const res = await getSkill(viewer, 'skill://shared-notes/SKILL.md');
    expect(res.error).toBeUndefined();
    expect((res.result as { skill?: { uri?: string } }).skill?.uri).toBe('skill://shared-notes/SKILL.md');
    await viewer.disconnect();
  });
});
