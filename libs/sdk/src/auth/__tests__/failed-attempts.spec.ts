/**
 * Failed sign-ins and client secrets are counted per client IP, and past the limit answered with 429. An attempt that
 * succeeds does not count.
 */
import 'reflect-metadata';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  authorizePath,
  CookieJar,
  disposeServers,
  httpGet,
  inputValue,
  postForm,
} from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, type FrontMcpConfigInput } from '../../common';
import type { LocalPrimaryAuth } from '../instances/instance.local-primary-auth';

@App({ id: 'desk', name: 'Desk' })
class DeskApp {}

const HOST = 'desk.example.com';
const REDIRECT_URI = 'http://127.0.0.1:5555/cb';

const servers: TestFetchServer[] = [];

afterAll(() => disposeServers(servers));

async function serve(): Promise<{ server: TestFetchServer; auth: LocalPrimaryAuth }> {
  const server = await createTestFetchServer({
    info: { name: 'failed-attempts', version: '1.0.0' },
    apps: [DeskApp],
    auth: {
      mode: 'local',
      clientCredentials: true,
      allowedScopes: ['desk.read'],
      dcr: {
        clients: [
          { clientId: 'desk-app', redirectUris: [REDIRECT_URI] },
          {
            clientId: 'desk-agent',
            clientSecret: 'desk-agent-test-value',
            tokenEndpointAuthMethod: 'client_secret_post',
            grantTypes: ['client_credentials'],
            scope: 'desk.read',
          },
        ],
      },
      login: { fields: { pin: { type: 'password', label: 'PIN', required: true } } },
      authenticate: async ({ fields }: { fields: Record<string, string> }) =>
        fields['pin'] === '1234' ? { ok: true, sub: 'dana' } : { ok: false, message: 'Wrong PIN' },
    },
  } as unknown as FrontMcpConfigInput);
  servers.push(server);
  return { server, auth: server.instance.getScopes()[0].auth as unknown as LocalPrimaryAuth };
}

/** The server as a client at this address reaches it. */
function from({ handler, instance }: TestFetchServer, hostname: string): TestFetchServer {
  return { instance, handler: (request) => handler(request, { remoteAddr: { hostname } }) };
}

/** Uses up the attempts of the callers without a known address, as these requests are. */
function useUpAttempts(auth: LocalPrimaryAuth, kind: string): void {
  while (auth.countAttempt(kind) === undefined);
}

function clientToken(server: TestFetchServer, secret = 'desk-agent-test-value'): Promise<Response> {
  const form = { grant_type: 'client_credentials', client_id: 'desk-agent', client_secret: secret };
  return postForm(server.handler, '/oauth/token', form, HOST, {}, new CookieJar());
}

async function signIn(server: TestFetchServer, pin = '1234'): Promise<Response> {
  const browser = new CookieJar();
  const path = authorizePath({ client_id: 'desk-app', redirect_uri: REDIRECT_URI, state: 'st' });
  const page = await httpGet(server.handler, path, HOST, {}, browser);
  const form = { pending_auth_id: inputValue(await page.text(), 'pending_auth_id') ?? '', pin };
  return postForm(server.handler, '/oauth/callback', form, HOST, { origin: `http://${HOST}` }, browser);
}

describe('failed attempts', () => {
  it('answer a client past the limit with 429 at the token endpoint, and sign-ins go on', async () => {
    const { server, auth } = await serve();
    useUpAttempts(auth, 'client:desk-agent');

    const refused = await clientToken(server);

    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await refused.json()).toMatchObject({ error: 'too_many_requests' });
    expect((await signIn(server)).status).toBe(302);
  });

  it('answer a browser past the limit with a 429 page, and clients go on', async () => {
    const { server, auth } = await serve();
    useUpAttempts(auth, 'sign-in');

    const refused = await signIn(server);

    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await refused.text()).toContain('Too many failed sign-ins');
    expect((await clientToken(server)).status).toBe(200);
  });

  it('are counted per address', async () => {
    const { server, auth } = await serve();
    const one = from(server, '192.0.2.10');
    const other = from(server, '192.0.2.20');
    for (let attempt = 0; attempt < 50; attempt++) {
      await signIn(one, '0000');
      await clientToken(one, 'another-value');
    }

    expect(auth.failedAttempts.getStats()).toEqual({ totalKeys: 2, totalRequests: 100 });

    expect([(await signIn(one)).status, (await clientToken(one)).status]).toEqual([429, 429]);
    expect([(await signIn(other)).status, (await clientToken(other)).status]).toEqual([302, 200]);
  }, 60_000);

  it('do not count the ones that succeed', async () => {
    const { server, auth } = await serve();

    for (let attempt = 0; attempt < 3; attempt++) {
      expect((await signIn(server)).status).toBe(302);
      expect((await clientToken(server)).status).toBe(200);
    }

    expect(auth.failedAttempts.getStats().totalRequests).toBe(0);
  });
});
