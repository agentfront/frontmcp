/**
 * Several connections of one caller with one provider (#1678), over the fetch handler as an MCP client and the user's
 * browser would drive them: a tool that names a connection in `authProviders` answers with that connection's connect
 * page, each connection keeps what its page took, and revoking one leaves the other.
 */
import 'reflect-metadata';

import { type CredentialProviderConfig } from '@frontmcp/auth';

import {
  createTestFetchServer,
  createTestJwtIssuer,
  rpc20260728,
  type JsonRpcMessage,
  type TestFetchServer,
  type TestJwtIssuer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers, httpGet, postForm } from '../../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../../common';
import { normalizeToolAuthProviders } from '../../../common/metadata/tool.metadata';

async function keyEndOf(tool: ToolContext, connection: string) {
  const resolved = await tool.authProviders.get('crm', { connection });
  return { keyEndsWith: resolved?.credential.type === 'api_key' ? resolved.credential.key.slice(-4) : '' };
}

@Tool({ name: 'crm_work', inputSchema: {}, authProviders: [{ name: 'crm', connection: 'work' }] })
class CrmWorkTool extends ToolContext {
  async execute() {
    return keyEndOf(this, 'work');
  }
}

@Tool({ name: 'crm_personal', inputSchema: {}, authProviders: [{ name: 'crm', connection: 'personal' }] })
class CrmPersonalTool extends ToolContext {
  async execute() {
    return keyEndOf(this, 'personal');
  }
}

@Tool({ name: 'crm_default', inputSchema: {}, authProviders: ['crm'] })
class CrmDefaultTool extends ToolContext {
  async execute() {
    return { connected: true };
  }
}

@Tool({ name: 'crm_disconnect_work', inputSchema: {} })
class CrmDisconnectWorkTool extends ToolContext {
  async execute() {
    await this.authProviders.revoke('crm', { connection: 'work' });
    return { revoked: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [CrmWorkTool, CrmPersonalTool, CrmDefaultTool, CrmDisconnectWorkTool] })
class DeskApp {}

const HOST = 'desk.example.com';
const RESOURCE = `http://${HOST}`;

const crm: CredentialProviderConfig = {
  name: 'crm',
  scope: 'user',
  loading: 'lazy',
  connections: true,
  factory: async () => null,
  connect: {
    label: 'CRM API key',
    verify: async ({ value }) => ({ ok: true, credential: { type: 'api_key', key: value, headerName: 'X-Api-Key' } }),
  },
};

const servers: TestFetchServer[] = [];
const savedJwtSecret = process.env['JWT_SECRET'];
let server: TestFetchServer;
let issuer: TestJwtIssuer;

beforeAll(async () => {
  process.env['JWT_SECRET'] = 'c'.repeat(64);
  issuer = await createTestJwtIssuer();
  server = await createTestFetchServer({
    info: { name: 'desk-connections', version: '1.0.0' },
    apps: [DeskApp],
    auth: {
      mode: 'transparent',
      provider: issuer.issuer,
      providerConfig: { jwks: issuer.jwks },
      expectedAudience: RESOURCE,
    } as NonNullable<FrontMcpConfigInput['auth']>,
    authProvidersVault: { confirmationCode: false, providers: [crm] },
  });
  servers.push(server);
});

afterAll(async () => {
  await disposeServers(servers);
  if (savedJwtSecret === undefined) delete process.env['JWT_SECRET'];
  else process.env['JWT_SECRET'] = savedJwtSecret;
});

async function call(token: string, tool: string): Promise<JsonRpcMessage> {
  const { message } = await rpc20260728(
    server.handler,
    'tools/call',
    { name: tool, arguments: {} },
    { headers: { host: HOST, authorization: `Bearer ${token}` } },
  );
  return message;
}

async function connect(token: string, tool: string, value: string): Promise<{ page: string; done: string }> {
  const meta = (await call(token, tool)).result?.['_meta'] as { authUrl: string };
  const connectPath = meta.authUrl.slice(RESOURCE.length);
  const page = await (await httpGet(server.handler, connectPath, HOST)).text();
  const linkToken = new URLSearchParams(connectPath.split('?')[1]).get('token') ?? '';
  const done = await (await postForm(server.handler, '/oauth/connect', { token: linkToken, value }, HOST)).text();
  return { page, done };
}

describe('two connections of one user with one provider', () => {
  it('are connected on pages of their own, used by their tools, and revoked one at a time', async () => {
    const alice = await issuer.sign({ aud: RESOURCE }, 'alice');
    const refused = await call(alice, 'crm_work');

    const work = await connect(alice, 'crm_work', 'ck_work_w0rk');
    const personal = await connect(alice, 'crm_personal', 'ck_personal_p3rs');

    expect(refused.result?.['_meta']).toMatchObject({ providers: ['crm:work'] });
    expect(work.page).toContain('Connect crm (work)');
    expect(work.done).toContain('&quot;crm (work)&quot; is now connected');
    expect(personal.page).toContain('Connect crm (personal)');
    expect((await call(alice, 'crm_work')).result?.['structuredContent']).toEqual({ keyEndsWith: 'w0rk' });
    expect((await call(alice, 'crm_personal')).result?.['structuredContent']).toEqual({ keyEndsWith: 'p3rs' });
    expect((await call(alice, 'crm_default')).result?.['isError']).toBe(true);

    await call(alice, 'crm_disconnect_work');

    expect((await call(alice, 'crm_work')).result?.['isError']).toBe(true);
    expect((await call(alice, 'crm_personal')).result?.['structuredContent']).toEqual({ keyEndsWith: 'p3rs' });
  });

  it("are another user's own: a connection of one user is never another's", async () => {
    const carol = await issuer.sign({ aud: RESOURCE }, 'carol');
    await connect(carol, 'crm_work', 'ck_carol_c4r0');

    expect((await call(await issuer.sign({ aud: RESOURCE }, 'dave'), 'crm_work')).result?.['isError']).toBe(true);
  });
});

describe("a tool's authProviders entry with a connection", () => {
  it("keeps a connection id, reads 'default' as the default connection, and refuses an id that is no id", () => {
    expect(
      normalizeToolAuthProviders([
        { name: 'crm', connection: 'work' },
        { name: 'crm', connection: 'default' },
      ]),
    ).toEqual([
      { name: 'crm', required: true, alias: 'crm', connection: 'work' },
      { name: 'crm', required: true, alias: 'crm' },
    ]);
    const decorate = (connection: string) => () =>
      Tool({ name: 'decorated', inputSchema: {}, authProviders: [{ name: 'crm', connection }] })(
        class extends ToolContext {
          async execute() {
            return {};
          }
        },
      );
    expect(decorate('work')).not.toThrow();
    expect(decorate('a:b')).toThrow();
  });
});

describe('the connect link of a server with an entry path', () => {
  it('opens at the root, where the page is, and its form goes there too', async () => {
    const withEntryPath = await createTestFetchServer({
      info: { name: 'desk-entry-path', version: '1.0.0' },
      apps: [DeskApp],
      http: { entryPath: '/mcp' },
      auth: {
        mode: 'transparent',
        provider: issuer.issuer,
        providerConfig: { jwks: issuer.jwks },
        expectedAudience: RESOURCE,
      } as NonNullable<FrontMcpConfigInput['auth']>,
      authProvidersVault: { confirmationCode: false, providers: [crm] },
    });
    servers.push(withEntryPath);
    const alice = await issuer.sign({ aud: RESOURCE }, 'alice');

    const { message } = await rpc20260728(
      withEntryPath.handler,
      'tools/call',
      { name: 'crm_default', arguments: {} },
      { path: '/mcp', headers: { host: HOST, authorization: `Bearer ${alice}` } },
    );
    const { authUrl } = message.result?.['_meta'] as { authUrl: string };

    expect(authUrl.startsWith(`${RESOURCE}/oauth/connect?token=`)).toBe(true);
    const page = await httpGet(withEntryPath.handler, authUrl.slice(RESOURCE.length), HOST);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('action="/oauth/connect"');
  });
});
