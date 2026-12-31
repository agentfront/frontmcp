/**
 * E2E Tests for `@Skill({ authorities })` Enforcement
 *
 * Boots the skills fixture in authorities mode (transparent IdP + authorities
 * engine, AUTHORITIES_MODE=1) and verifies the `admin-gated` skill is:
 *   - DENIED on direct load for an unauthorized caller (frontmcp/skills/load → -32003),
 *     and read as an unknown skill at skill://admin-gated/SKILL.md (-32602), and
 *   - HIDDEN from discovery (frontmcp/skills/search, skills/list) for an
 *     unauthorized caller,
 * while an `admin` caller can both discover and load it. Skills WITHOUT
 * authorities (e.g. review-pr) remain visible and loadable for everyone.
 */
import { expect, McpTestClient, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params: Record<string, unknown>;
}

interface SkillsListResult {
  skills: Array<{ uri: string; frontmatter: { name: string } }>;
}

let reqId = 5000;

describe('Skill Authorities E2E', () => {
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

  async function connectWithClaims(claims: Record<string, unknown>): Promise<McpTestClient> {
    const token = await tokenFactory.createTestToken({
      sub: (claims['sub'] as string) ?? 'test-user',
      claims,
    });
    return McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      auth: { token },
    }).buildAndConnect();
  }

  function rpc(method: string, params: Record<string, unknown>): JsonRpcRequest {
    return { jsonrpc: '2.0', id: reqId++, method, params };
  }

  async function namesListed(client: McpTestClient): Promise<string[]> {
    const res = await client.raw.request(rpc('skills/list', {}));
    expect(res.error).toBeUndefined();
    return (res.result as unknown as SkillsListResult).skills.map((skill) => skill.frontmatter.name);
  }

  // ============================================================
  // Direct load deny (frontmcp/skills/load)
  // ============================================================

  describe('frontmcp/skills/load — direct load deny', () => {
    it('allows an admin to load the gated skill', async () => {
      const client = await connectWithClaims({ sub: 'admin', roles: ['admin'] });
      const res = await client.raw.request(rpc('frontmcp/skills/load', { skillIds: ['admin-gated'] }));
      expect(res.error).toBeUndefined();
      const result = res.result as { skills: Array<{ id: string }> };
      expect(result.skills.map((s) => s.id)).toContain('admin-gated');
      await client.disconnect();
    });

    it('denies a non-admin from loading the gated skill (-32003)', async () => {
      const client = await connectWithClaims({ sub: 'viewer', roles: ['viewer'] });
      const res = await client.raw.request(rpc('frontmcp/skills/load', { skillIds: ['admin-gated'] }));
      expect(res.error).toBeDefined();
      expect(res.error?.code).toBe(-32003);
      await client.disconnect();
    });

    it('allows everyone to load a skill without authorities (review-pr)', async () => {
      const client = await connectWithClaims({ sub: 'viewer', roles: ['viewer'] });
      const res = await client.raw.request(rpc('frontmcp/skills/load', { skillIds: ['review-pr'] }));
      expect(res.error).toBeUndefined();
      const result = res.result as { skills: Array<{ id: string }> };
      expect(result.skills.map((s) => s.id)).toContain('review-pr');
      await client.disconnect();
    });
  });

  // ============================================================
  // SEP-2640 skill:// read deny
  // ============================================================

  describe('skill://admin-gated/SKILL.md — resource read deny', () => {
    it('allows an admin to read the gated SKILL.md', async () => {
      const client = await connectWithClaims({ sub: 'admin', roles: ['admin'] });
      const res = await client.resources.read('skill://admin-gated/SKILL.md');
      expect(res).toBeSuccessful();
      await client.disconnect();
    });

    it('answers a non-admin reading the gated SKILL.md as for an unknown skill (-32602)', async () => {
      const client = await connectWithClaims({ sub: 'viewer', roles: ['viewer'] });
      const res = await client.resources.read('skill://admin-gated/SKILL.md');
      expect(res).toBeError();
      expect(res.error?.code).toBe(-32602);
      await client.disconnect();
    });

    it('allows everyone to read a SKILL.md without authorities (review-pr)', async () => {
      const client = await connectWithClaims({ sub: 'viewer', roles: ['viewer'] });
      const res = await client.resources.read('skill://review-pr/SKILL.md');
      expect(res).toBeSuccessful();
      await client.disconnect();
    });
  });

  // ============================================================
  // Discovery filtering (frontmcp/skills/search + skills/list)
  // ============================================================

  describe('Discovery filtering', () => {
    it('hides the gated skill from a non-admin in frontmcp/skills/search', async () => {
      const client = await connectWithClaims({ sub: 'viewer', roles: ['viewer'] });
      const res = await client.raw.request(rpc('frontmcp/skills/search', { query: 'admin restricted workflow' }));
      expect(res.error).toBeUndefined();
      const result = res.result as { skills: Array<{ id: string }> };
      expect(result.skills.map((s) => s.id)).not.toContain('admin-gated');
      await client.disconnect();
    });

    it('shows the gated skill to an admin in frontmcp/skills/search', async () => {
      const client = await connectWithClaims({ sub: 'admin', roles: ['admin'] });
      const res = await client.raw.request(rpc('frontmcp/skills/search', { query: 'admin restricted workflow' }));
      expect(res.error).toBeUndefined();
      const result = res.result as { skills: Array<{ id: string }> };
      expect(result.skills.map((s) => s.id)).toContain('admin-gated');
      await client.disconnect();
    });

    it('hides the gated skill from skills/list for a non-admin', async () => {
      const client = await connectWithClaims({ sub: 'viewer', roles: ['viewer'] });
      const names = await namesListed(client);
      expect(names).not.toContain('admin-gated');
      // Unrestricted skills still listed.
      expect(names).toContain('review-pr');
      await client.disconnect();
    });

    it('shows the gated skill in skills/list for an admin', async () => {
      const client = await connectWithClaims({ sub: 'admin', roles: ['admin'] });
      const names = await namesListed(client);
      expect(names).toContain('admin-gated');
      await client.disconnect();
    });
  });
});
