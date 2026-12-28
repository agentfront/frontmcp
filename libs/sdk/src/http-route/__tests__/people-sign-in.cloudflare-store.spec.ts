/**
 * People sign-in on a server whose persistent questions are in a Cloudflare store: its codes and sessions are there
 * too, so a code made at one isolate signs a person in at another, and a restart signs nobody out.
 */
import 'reflect-metadata';

import { LoopbackTokenAuth } from '@frontmcp/auth';
import { type CloudflareD1Database } from '@frontmcp/utils';

import { createTestD1Database } from '../../__test-utils__/helpers/cloudflare-stores.helpers';
import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, LogLevel, type FrontMcpConfigInput } from '../../common';
import { InvalidPeopleAuthOptionsError } from '../../errors';
import { type Scope } from '../../scope/scope.instance';

const ORIGIN = 'https://desk.example.com';

@App({ id: 'desk', name: 'Desk' })
class DeskApp {}

describe('people sign-in in the Cloudflare store of the persistent questions', () => {
  const servers: TestFetchServer[] = [];
  let database: CloudflareD1Database;
  let stderr: string[];

  beforeEach(() => {
    database = createTestD1Database();
    stderr = [];
    jest.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      stderr.push(String(chunk));
      return true;
    });
  });

  afterEach(async () => {
    await disposeServers(servers.splice(0));
    jest.restoreAllMocks();
  });

  async function startIsolate(people: Record<string, unknown> = {}) {
    const server = await createTestFetchServer({
      info: { name: 'desk', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off, enableConsole: false },
      http: { auth: { people: { mode: 'loopback-token', ...people } } },
      elicitation: {
        enabled: true,
        persistent: { storage: { type: 'cloudflare-d1', cloudflareD1: { database } } },
      },
    } as FrontMcpConfigInput);
    servers.push(server);
    const auth = (server.instance.getScopes()[0] as Scope).providers.get(LoopbackTokenAuth);
    const post = (path: string, body: string, cookie = '') =>
      server.handler(
        new Request(`${ORIGIN}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ORIGIN, Cookie: cookie },
          body,
        }),
      );
    return {
      auth,
      login: (code: string) => post('/_frontmcp/people/login', `code=${code}`),
      logout: (cookie: string) => post('/_frontmcp/people/logout', '', cookie),
      inbox: async (cookie: string) =>
        (await server.handler(new Request(`${ORIGIN}/_frontmcp/questions`, { headers: { Cookie: cookie } }))).status,
    };
  }

  const cookieOf = (response: Response) => (response.headers.get('set-cookie') ?? '').split(';')[0];

  it('signs a person in with a code of another isolate, at every isolate, also one that starts later', async () => {
    const [asking, serving] = [await startIsolate(), await startIsolate()];
    const { code } = await asking.auth.issueCode({ subject: 'principal:alice' });

    const login = await serving.login(code);
    const again = await asking.login(code);
    const cookie = cookieOf(login);
    const later = await startIsolate();

    expect([login.status, again.status]).toEqual([200, 401]);
    expect(login.headers.get('set-cookie')).toMatch(/; HttpOnly; Secure; SameSite=Strict/);
    expect(await Promise.all([asking, serving, later].map((isolate) => isolate.inbox(cookie)))).toEqual([
      200, 200, 200,
    ]);
  });

  it('signs a person out at every isolate', async () => {
    const [first, second] = [await startIsolate(), await startIsolate()];
    const { code } = await first.auth.issueCode({ subject: 'principal:alice' });
    const cookie = cookieOf(await first.login(code));

    const logout = await second.logout(cookie);

    expect(logout.status).toBe(200);
    expect(await Promise.all([first.inbox(cookie), second.inbox(cookie)])).toEqual([401, 401]);
  });

  it("prints no startup token, with startupToken: 'stderr' too, since a Worker's stderr is its log", async () => {
    await startIsolate({ startupToken: 'stderr' });

    expect(stderr.join('')).not.toContain('sign-in token');
  });

  it('refuses store: false, which would keep the sign-ins in one isolate', async () => {
    const starting = startIsolate({ store: false });

    await expect(starting).rejects.toThrow(InvalidPeopleAuthOptionsError);
    await expect(starting).rejects.toThrow(/leave store out/);
  });
});
