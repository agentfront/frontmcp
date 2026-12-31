/**
 * The apps of a client acting for itself on a server with `incrementalAuth`: those its `dcr.clients` entry lists, else
 * those whose declared scopes it all has. An app neither names stays closed, and no sign-in page is offered for it.
 */
import 'reflect-metadata';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { decodeJwtPayload, disposeServers, postForm } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, ResourceContext, ResourceTemplate, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';

const HOST = 'desk.example.com';
const SECRET = 'robot-test-value';

const toolOf = (name: string, scopes?: string[]) => {
  @Tool({
    name,
    inputSchema: {},
    ...(scopes && { authProviders: [{ name: 'crm', required: false, scopes }] }),
  })
  class NamedTool extends ToolContext {
    async execute() {
      return { ran: name };
    }
  }
  return NamedTool;
};

@App({ id: 'notes', name: 'Notes', tools: [toolOf('list_notes')] })
class NotesApp {}

@App({ id: 'crm', name: 'CRM', tools: [toolOf('read_crm', ['crm.read']), toolOf('write_crm', ['crm.write'])] })
class CrmApp {}

// Only tools have `authProviders` in their types; the metadata documents and the apps of a client read it everywhere
@ResourceTemplate({
  name: 'payroll',
  uriTemplate: 'crm://payroll/{id}',
  ...({ authProviders: [{ name: 'crm', required: false, scopes: ['crm.write'] }] } as object),
})
class PayrollResource extends ResourceContext {
  async execute(uri: string) {
    return { contents: [{ uri, text: 'payroll' }] };
  }
}

@App({ id: 'hr', name: 'HR', tools: [toolOf('read_hr', ['crm.read'])], resources: [PayrollResource] })
class HrApp {}

const servers: TestFetchServer[] = [];
const savedSecret = process.env['JWT_SECRET'];

beforeAll(() => {
  process.env['JWT_SECRET'] = 's'.repeat(64);
});

afterAll(async () => {
  await disposeServers(servers);
  if (savedSecret === undefined) delete process.env['JWT_SECRET'];
  else process.env['JWT_SECRET'] = savedSecret;
});

async function serverWith(
  client: object,
  auth: object = { incrementalAuth: { enabled: true } },
  apps: FrontMcpConfigInput['apps'] = [NotesApp, CrmApp],
) {
  const robot = {
    clientId: 'robot',
    clientSecret: SECRET,
    tokenEndpointAuthMethod: 'client_secret_post',
    grantTypes: ['client_credentials'],
    ...client,
  };
  const server = await createTestFetchServer({
    info: { name: 'desk', version: '1.0.0' },
    apps,
    auth: {
      mode: 'local',
      clientCredentials: true,
      allowedScopes: ['crm.read', 'crm.write'],
      dcr: { clients: [robot] },
      ...auth,
    },
  } as unknown as FrontMcpConfigInput);
  servers.push(server);
  return server;
}

async function tokenAt(server: TestFetchServer, form: Record<string, string> = {}): Promise<string> {
  const request = { grant_type: 'client_credentials', client_id: 'robot', client_secret: SECRET, ...form };
  const response = await postForm(server.handler, '/oauth/token', request, HOST);
  expect(response.status).toBe(200);
  return String(((await response.json()) as Record<string, unknown>)['access_token']);
}

async function callAt(server: TestFetchServer, token: string, name: string) {
  const headers = { host: HOST, authorization: `Bearer ${token}` };
  const { status, message } = await rpc20260728(server.handler, 'tools/call', { name, arguments: {} }, { headers });
  return { status, text: JSON.stringify(message) };
}

describe('the apps of a client that acts for itself', () => {
  it.each([
    ['its list', { apps: ['notes'] }, {}, ['notes']],
    ['its list, whatever its scopes are', { apps: ['notes'], scope: 'crm.read crm.write' }, {}, ['notes']],
    ['an empty list', { apps: [], scope: 'crm.read crm.write' }, {}, []],
    ['the app whose scopes it all has', { scope: 'crm.read crm.write' }, {}, ['crm']],
    ['no app of whose scopes one is missing', { scope: 'crm.read' }, {}, []],
    ['no app of whose scopes one was not requested', { scope: 'crm.read crm.write' }, { scope: 'crm.read' }, []],
    ['no app without a list and scopes', {}, {}, []],
  ])('are those of %s', async (_case, client, form, apps) => {
    const server = await serverWith(client);
    const token = await tokenAt(server, form as Record<string, string>);
    expect(decodeJwtPayload(token)['authorized_apps']).toEqual(apps);
    for (const [app, tool] of [
      ['notes', 'list_notes'],
      ['crm', 'write_crm'],
    ]) {
      const { text } = await callAt(server, token, tool);
      if ((apps as string[]).includes(app)) expect(text).toContain(`"ran":"${tool}"`);
      else expect(text).toContain(`the app ${app} is not granted to this client`);
      expect(text).not.toContain('/oauth/authorize');
    }
  });

  it('need the scopes of the resource templates of an app too', async () => {
    const appsWith = async (scope: string) => {
      const server = await serverWith({ scope }, { incrementalAuth: { enabled: true } }, [HrApp]);
      return decodeJwtPayload(await tokenAt(server))['authorized_apps'];
    };

    expect(await appsWith('crm.read')).toEqual([]);
    expect(await appsWith('crm.read crm.write')).toEqual(['hr']);
  });

  it('are not named, and none is closed, without incrementalAuth', async () => {
    const server = await serverWith({ apps: ['notes'] }, {});
    const token = await tokenAt(server);
    expect(decodeJwtPayload(token)).not.toHaveProperty('authorized_apps');
    expect((await callAt(server, token, 'write_crm')).text).toContain('"ran":"write_crm"');
  });

  it('end with the list: a token for an app it no longer names is refused', async () => {
    const token = await tokenAt(await serverWith({ apps: ['notes', 'crm'] }));
    expect((await callAt(await serverWith({ apps: ['notes', 'crm'] }), token, 'list_notes')).status).toBe(200);
    expect((await callAt(await serverWith({ apps: ['notes'] }), token, 'list_notes')).status).toBe(401);
  });

  it('are for the client_credentials grant only', async () => {
    const grantTypes = ['urn:ietf:params:oauth:grant-type:jwt-bearer'];
    await expect(serverWith({ apps: ['notes'], grantTypes })).rejects.toThrow(
      'apps is for the client_credentials grant',
    );
  });
});
