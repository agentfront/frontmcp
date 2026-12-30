/** `auth.ui.error` on a sign-in that cannot go on, and `auth.extras` items on a server that runs as several instances. */
import 'reflect-metadata';

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createTestFetchServer, type TestFetchServer } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { authorizePath, disposeServers, httpGet } from '../../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../../common';

const HOST = 'desk.example.com';
const CLIENT_ID = 'desk-client';
const REDIRECT_URI = 'http://127.0.0.1:5555/cb';

@Tool({ name: 'whoami', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    return 'someone';
  }
}

@App({ id: 'desk', name: 'Desk', tools: [WhoAmITool] })
class DeskApp {}

describe('custom sign-in pages', () => {
  const directory = mkdtempSync(join(tmpdir(), 'auth-ui-instances-'));
  const servers: TestFetchServer[] = [];
  const savedSecret = process.env['JWT_SECRET'];

  beforeAll(() => {
    process.env['JWT_SECRET'] = 'auth-ui-instances-spec-secret-32-bytes';
    writeFileSync(join(directory, 'page.tsx'), 'export default function Page() { return <main>desk page</main>; }');
  });
  afterAll(async () => {
    await disposeServers(servers);
    rmSync(directory, { recursive: true });
    if (savedSecret === undefined) delete process.env['JWT_SECRET'];
    else process.env['JWT_SECRET'] = savedSecret;
  });

  async function instance(slots: string[]): Promise<TestFetchServer> {
    const server = await createTestFetchServer({
      info: { name: 'desk', version: '1.0.0' },
      apps: [DeskApp],
      auth: {
        mode: 'local',
        dcr: { clients: [{ clientId: CLIENT_ID, redirectUris: [REDIRECT_URI] }] },
        tokenStorage: { sqlite: { path: join(directory, 'tokens.sqlite') } },
        ui: Object.fromEntries(slots.map((slot) => [slot, join(directory, 'page.tsx')])),
        extras: { 'keys:add': async ({ key }: Record<string, unknown>) => ({ ok: true, addedItems: [{ key }] }) },
      },
    } as unknown as FrontMcpConfigInput);
    servers.push(server);
    return server;
  }

  const flowStateOf = (html: string) =>
    JSON.parse(/window\["__FRONTMCP_AUTH__"\] = (.*);<\/script>/.exec(html)?.[1] ?? '{}') as Record<string, string>;

  it('show the error page of auth.ui.error, and the built-in one without it', async () => {
    const path = '/oauth/callback?pending_auth_id=unknown';
    const custom = await httpGet((await instance(['error'])).handler, path, HOST);
    const builtIn = await httpGet((await instance([])).handler, path, HOST);

    const html = await custom.text();
    expect(custom.status).toBe(builtIn.status);
    expect(html).toContain('desk page');
    expect(flowStateOf(html)).toMatchObject({ slot: 'error', error: expect.stringContaining('expired') });
    expect(await builtIn.text()).toContain('Authorization Error');
  });

  it('find the items of auth.extras on every instance', async () => {
    const [first, second] = [await instance(['login']), await instance(['login'])];
    const path = authorizePath({ client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, state: 's' });
    const page = await httpGet(first.handler, path, HOST);
    const { pendingAuthId, csrfToken } = flowStateOf(await page.text());
    const add = async (server: TestFetchServer, key: string) => {
      const response = await server.handler(
        new Request(`http://${HOST}/oauth/ui/extra`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'keys:add', pending_auth_id: pendingAuthId, csrf: csrfToken, key }),
        }),
      );
      return (await response.json()) as { addedItems?: unknown };
    };

    await add(first, 'one');

    expect(await add(second, 'two')).toMatchObject({ addedItems: { 'keys:add': [{ key: 'one' }, { key: 'two' }] } });
  });
});
