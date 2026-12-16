/**
 * Transparent mode in front of an upstream authorization server that redeems Workload Authorization Grants.
 *
 * FrontMCP runs no WAG code here: the upstream issues the workload's access token. The server marks those tokens as
 * machines through `auth.principal`, from a claim the upstream sets itself, and logs one info line when the upstream's
 * metadata lists the WAG profile, on the metadata fetch it already makes to find the upstream's keys.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { expect, McpTestClient, TestServer, TestTokenFactory } from '@frontmcp/testing';

const WAG_GRANT_PROFILE = 'urn:ietf:params:oauth:grant-profile:wag';
const WORKLOAD_CLAIM = 'workload_client';
const NOTICE = `The upstream authorization server lists ${WAG_GRANT_PROFILE}`;

describe('Transparent mode: tokens an upstream issued for Workload Authorization Grants', () => {
  let upstream: Server;
  let upstreamUrl: string;
  let secondIssuer: string;
  let tokenFactory: TestTokenFactory;
  let server: TestServer;
  const upstreamRequests: string[] = [];

  beforeAll(async () => {
    // The upstream serves no key set at /.well-known/jwks.json, so the server reads its metadata to find the keys
    upstream = createServer((req, res) => {
      upstreamRequests.push(req.url ?? '');
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.url === '/.well-known/oauth-authorization-server') {
        send(200, {
          issuer: upstreamUrl,
          token_endpoint: `${upstreamUrl}/token`,
          jwks_uri: `${upstreamUrl}/keys`,
          grant_types_supported: ['urn:ietf:params:oauth:grant-type:jwt-bearer'],
          authorization_grant_profiles_supported: [WAG_GRANT_PROFILE],
        });
      } else if (req.url === '/keys') {
        tokenFactory.getPublicJwks().then((jwks) => send(200, jwks));
      } else {
        send(404, { error: 'not_found' });
      }
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    secondIssuer = `${upstreamUrl}/second`;
    tokenFactory = new TestTokenFactory({ issuer: upstreamUrl, audience: upstreamUrl });

    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-transparent/src/main.workload.ts',
      project: 'demo-e2e-transparent',
      env: {
        IDP_PROVIDER_URL: upstreamUrl,
        IDP_SECOND_ISSUER: secondIssuer,
        IDP_EXPECTED_AUDIENCE: upstreamUrl,
        WORKLOAD_CLAIM,
      },
      startupTimeout: 30000,
    });
  }, 60000);

  afterAll(async () => {
    await server?.stop();
    await new Promise<void>((resolve) => (upstream ? upstream.close(() => resolve()) : resolve()));
  });

  /** Calls a tool with a token the upstream issued for these claims. */
  async function call<T>(tool: string, sub: string, claims: Record<string, unknown> = {}, iss?: string): Promise<T> {
    const token = await tokenFactory.createTestToken({ sub, claims, ...(iss !== undefined && { iss }) });
    const client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      auth: { token },
      // Stateless: with no verified session, the session-scoped identity is the caller's
      protocolVersion: '2026-07-28',
    }).buildAndConnect();
    try {
      const result = await client.tools.call(tool, {});
      expect(result).toBeSuccessful();
      return result.json<T>();
    } finally {
      await client.disconnect();
    }
  }

  const principalOf = (sub: string, claims: Record<string, unknown>) =>
    call<{ principal: Record<string, unknown> }>('whoami', sub, claims).then((answer) => answer.principal);
  const identityOf = (sub: string, claims: Record<string, unknown> = {}, iss?: string) =>
    call<{ identity: string | null }>('session-identity', sub, claims, iss).then((answer) => answer.identity);
  const noticeLines = () => server.getLogs().filter((line) => line.includes(NOTICE));

  it('makes no request to the upstream at startup, and logs no notice before the first token', () => {
    expect(upstreamRequests).toEqual([]);
    expect(noticeLines()).toHaveLength(0);
  });

  it('resolves a token carrying the configured claim as a machine', async () => {
    const principal = await principalOf('platform-a|agent/1', { [WORKLOAD_CLAIM]: 'platform-a' });

    expect(principal).toMatchObject({ kind: 'machine', sub: 'platform-a|agent/1' });
  });

  it('logs the notice once, on the metadata fetch that found the upstream keys', async () => {
    await principalOf('platform-a|agent/2', { [WORKLOAD_CLAIM]: 'platform-a' });

    expect(upstreamRequests).toContain('/.well-known/oauth-authorization-server');
    expect(noticeLines()).toHaveLength(1);
    expect(noticeLines()[0]).toContain('auth.principal');
  });

  it('does not mark a token as a machine for a platform, gty or agent_id claim copied from the grant', async () => {
    const principal = await principalOf('platform-a|agent/1', {
      platform: 'agent-platform',
      gty: WAG_GRANT_PROFILE,
      agent_id: 'agent/1',
    });

    expect(principal).toMatchObject({ kind: 'person', sub: 'platform-a|agent/1' });
    expect(principal).not.toHaveProperty('workload');
  });

  it('keeps a token without the configured claim a person', async () => {
    expect(await principalOf('dana', { email: 'dana@example.com' })).toMatchObject({ kind: 'person', sub: 'dana' });
  });

  it("gives tokens with sub 'agent/1' from two issuers different session-scoped identities", async () => {
    const fromUpstream = await identityOf('agent/1', { [WORKLOAD_CLAIM]: 'platform-a' });
    const fromSecond = await identityOf('agent/1', { [WORKLOAD_CLAIM]: 'platform-b' }, secondIssuer);

    expect(fromUpstream).toBe('principal:agent/1');
    expect(fromSecond).toBe(`issuer-principal:${encodeURIComponent(secondIssuer)}:agent/1`);
  });

  it("keeps agent/1 of two providers apart under one issuer only when the upstream's sub names the provider", async () => {
    const providerA = await identityOf('platform-a|agent/1', { [WORKLOAD_CLAIM]: 'platform-a' });
    const providerB = await identityOf('platform-b|agent/1', { [WORKLOAD_CLAIM]: 'platform-b' });
    expect(providerA).toBe('principal:platform-a|agent/1');
    expect(providerB).toBe('principal:platform-b|agent/1');

    // An upstream that copies the grant's sub gives both agents one identity, which is why the docs require a
    // provider-qualified subject
    const copiedA = await identityOf('agent/1', { [WORKLOAD_CLAIM]: 'platform-a' });
    const copiedB = await identityOf('agent/1', { [WORKLOAD_CLAIM]: 'platform-b' });
    expect(copiedA).toBe('principal:agent/1');
    expect(copiedB).toBe(copiedA);
  });

  it('logs the notice only once over all the tokens above', () => {
    expect(noticeLines()).toHaveLength(1);
  });
});
