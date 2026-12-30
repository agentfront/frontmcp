/**
 * Only a server with an authorization server advertises one. A public or static server answers
 * `/.well-known/oauth-authorization-server` with 404 (it used to redirect to a leftover
 * `http://localhost:<port>`) and names no `authorization_servers` in its protected resource metadata.
 */
import 'reflect-metadata';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers, httpGet } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { ok: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

type AuthConfig = NonNullable<FrontMcpConfigInput['auth']>;

const HOST = 'desk.example.com';
const servers: TestFetchServer[] = [];
let previousSecret: string | undefined;

beforeAll(() => {
  previousSecret = process.env['JWT_SECRET'];
  process.env['JWT_SECRET'] = 'k'.repeat(64);
});

afterAll(async () => {
  await disposeServers(servers);
  if (previousSecret === undefined) delete process.env['JWT_SECRET'];
  else process.env['JWT_SECRET'] = previousSecret;
});

async function serverWith(auth: AuthConfig, http?: FrontMcpConfigInput['http']): Promise<TestFetchServer> {
  const server = await createTestFetchServer({ info: { name: 'desk', version: '1.0.0' }, apps: [DeskApp], auth, http });
  servers.push(server);
  return server;
}

describe('authorization server discovery by auth mode', () => {
  it.each([
    ['public', { mode: 'public' }],
    ['public with an issuer', { mode: 'public', issuer: 'https://login.example.com' }],
    ['static', { mode: 'static', tokens: ['t'.repeat(32)] }],
  ])('%s: no authorization server metadata, and none named in the resource metadata', async (_mode, auth) => {
    const server = await serverWith(auth as AuthConfig);

    const metadata = await httpGet(server.handler, '/.well-known/oauth-authorization-server', HOST);
    const resource = await httpGet(server.handler, '/.well-known/oauth-protected-resource', HOST);

    expect(metadata.status).toBe(404);
    expect(metadata.headers.get('location')).toBeNull();
    expect(resource.status).toBe(200);
    const body = (await resource.json()) as Record<string, unknown>;
    expect(body['resource']).toBe(`http://${HOST}`);
    expect(body).not.toHaveProperty('authorization_servers');
  });

  it("transparent: redirects to the provider's metadata, without doubling a trailing slash", async () => {
    const server = await serverWith({
      mode: 'transparent',
      provider: 'https://idp.example.com/',
      expectedAudience: `http://${HOST}`,
    } as AuthConfig);

    const metadata = await httpGet(server.handler, '/.well-known/oauth-authorization-server', HOST);

    expect(metadata.status).toBe(302);
    expect(metadata.headers.get('location')).toBe('https://idp.example.com/.well-known/oauth-authorization-server');
  });

  it.each([['https://idp.example.com'], ['https://idp.example.com/'], ['https://idp.example.com/tenants/acme']])(
    'transparent: names the provider %s as the authorization server, not itself',
    async (provider) => {
      const server = await serverWith({
        mode: 'transparent',
        provider,
        expectedAudience: `http://${HOST}`,
      } as AuthConfig);

      const resource = (await (
        await httpGet(server.handler, '/.well-known/oauth-protected-resource', HOST)
      ).json()) as Record<string, unknown>;

      expect(resource['resource']).toBe(`http://${HOST}`);
      expect(resource['authorization_servers']).toEqual([provider]);
    },
  );

  it('local: serves its own metadata and names itself in the resource metadata', async () => {
    const server = await serverWith({ mode: 'local' } as AuthConfig);

    const metadata = await httpGet(server.handler, '/.well-known/oauth-authorization-server', HOST);
    const resource = (await (
      await httpGet(server.handler, '/.well-known/oauth-protected-resource', HOST)
    ).json()) as Record<string, unknown>;

    expect(metadata.status).toBe(200);
    expect(((await metadata.json()) as Record<string, unknown>)['issuer']).toBe(`http://${HOST}`);
    expect(resource['authorization_servers']).toEqual([`http://${HOST}`]);
  });

  it.each([
    ['the origin', `http://${HOST}`],
    ['the origin with the entry path', `http://${HOST}/mcp`],
    ['an address behind a proxy path', `http://${HOST}/desk`],
  ])('local with an entry path: the metadata is where %s as local.issuer leads', async (_label, issuer) => {
    const server = await serverWith({ mode: 'local', local: { issuer } } as AuthConfig, { entryPath: '/mcp' });

    const resource = await httpGet(server.handler, '/.well-known/oauth-protected-resource/mcp', HOST);
    const { authorization_servers: named } = (await resource.json()) as { authorization_servers: string[] };
    expect(named).toEqual([issuer]);

    // RFC 8414 section 3.1: the document's path goes between the host and the path of the issuer
    const issuerPath = new URL(issuer).pathname.replace(/^\/$/, '');
    const metadata = await httpGet(server.handler, `/.well-known/oauth-authorization-server${issuerPath}`, HOST);
    expect(metadata.status).toBe(200);
    expect(((await metadata.json()) as Record<string, unknown>)['issuer']).toBe(issuer);
  });

  it.each([
    ['the origin', `http://${HOST}`, '/mcp', ''],
    ['the origin with the entry path', `http://${HOST}/mcp`, '/mcp', ''],
    ['an address behind a proxy path', `http://${HOST}/desk`, '/mcp', '/desk'],
    ['an https address without an entry path', `https://${HOST}`, undefined, ''],
  ])(
    'local: the keys are where jwks_uri leads with %s as local.issuer',
    async (_label, issuer, entryPath, proxyPath) => {
      const server = await serverWith({ mode: 'local', local: { issuer } } as AuthConfig, { entryPath });

      const metadata = await httpGet(server.handler, `/.well-known/oauth-authorization-server${entryPath ?? ''}`, HOST);
      const { jwks_uri: keysAddress } = (await metadata.json()) as { jwks_uri: string };
      const { origin, pathname } = new URL(keysAddress);
      expect(origin).toBe(new URL(issuer).origin);
      expect(pathname.startsWith(proxyPath)).toBe(true);

      const keys = await httpGet(server.handler, pathname.slice(proxyPath.length), HOST);
      expect(keys.status).toBe(200);
      expect(await keys.json()).toHaveProperty('keys');
    },
  );

  it.each(['', '/mcp', '/mcp/desk'].map((path) => `http://${HOST}${path}`))(
    'local, for one app: the keys are where jwks_uri leads with %s as local.issuer',
    async (issuer) => {
      const server = await createTestFetchServer({
        info: { name: 'desk', version: '1.0.0' },
        apps: [DeskApp],
        splitByApp: true,
        auth: { mode: 'local', local: { issuer } },
        http: { entryPath: '/mcp' },
      });
      servers.push(server);

      const metadata = await httpGet(server.handler, '/.well-known/oauth-authorization-server/mcp/desk', HOST);
      const { jwks_uri: keysAddress } = (await metadata.json()) as { jwks_uri: string };
      const keys = await httpGet(server.handler, new URL(keysAddress).pathname, HOST);

      expect(keysAddress).toBe(`http://${HOST}/mcp/desk/.well-known/jwks.json`);
      expect(keys.status).toBe(200);
    },
  );

  it('local with an entry path: answers nowhere else', async () => {
    const auth = { mode: 'local', local: { issuer: `http://${HOST}` } } as AuthConfig;
    const server = await serverWith(auth, { entryPath: '/mcp' });

    const metadata = await httpGet(server.handler, '/.well-known/oauth-authorization-server/other', HOST);
    expect(metadata.status).toBe(404);
  });
});
