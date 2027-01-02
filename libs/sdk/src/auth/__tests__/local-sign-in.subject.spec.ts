/**
 * Local sign-in without an `authenticate` verifier: the typed email is marked `email_verified: false` in the token, and
 * so is one its provider does not call verified. A configured provider names the user by the account linked, not by the
 * typed email.
 * `federatedAuth.subjectFrom: 'email'` names the user by the typed email, as 1.x did. What an `authenticate` verifier
 * returns holds for a sign-in that goes on to a provider too.
 */
import 'reflect-metadata';

import { credentialUserOwner } from '@frontmcp/auth';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  authorizePath,
  CookieJar,
  decodeJwtPayload,
  disposeServers,
  exchangeCode,
  httpGet,
  inputValue,
  postForm,
} from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { type LocalPrimaryAuth } from '../instances/instance.local-primary-auth';

@Tool({ name: 'whoami', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    return { sub: this.auth.user.sub };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [WhoAmITool] })
class DeskApp {}

const HOST = 'desk.example.com';
const CLIENT_ID = 'desk-client';
const REDIRECT_URI = 'http://127.0.0.1:5555/cb';
const GITHUB = 'https://github.example.com';
const GITLAB = 'https://gitlab.example.com';

type AuthConfig = NonNullable<FrontMcpConfigInput['auth']>;

const servers: TestFetchServer[] = [];
const realFetch = globalThis.fetch;

/** The provider account each upstream code signs in to. */
const accounts: Record<string, { sub: string; email?: string; email_verified?: boolean; name?: string }> = {
  'code-nour': { sub: 'gh|nour', email: 'nour@example.com', email_verified: true, name: 'Nour' },
  'code-omar': { sub: 'gh|omar', email: 'omar@example.com', name: 'Omar' },
  'code-lina': { sub: 'gh|lina' },
  'code-gitlab-omar': { sub: 'gl|omar', email: 'omar@gitlab.example.com', name: 'Omar GitLab' },
};

beforeAll(() => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== GITHUB && url.origin !== GITLAB) return realFetch(input, init);
    if (url.pathname === '/token') {
      const code = new URLSearchParams(String(init?.body)).get('code') ?? '';
      return Response.json({ access_token: `at-${code}`, token_type: 'Bearer', expires_in: 3600 });
    }
    if (url.pathname === '/userinfo') {
      const authorization = new Headers(init?.headers).get('authorization') ?? '';
      return Response.json(accounts[authorization.replace(/^Bearer at-/, '')] ?? {});
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await disposeServers(servers);
});

async function serverWith(auth: Record<string, unknown>): Promise<TestFetchServer> {
  const server = await createTestFetchServer({
    info: { name: 'local-sign-in-subject', version: '1.0.0' },
    apps: [DeskApp],
    auth: {
      mode: 'local',
      dcr: { clients: [{ clientId: CLIENT_ID, redirectUris: [REDIRECT_URI] }] },
      ...auth,
    } as AuthConfig,
  });
  servers.push(server);
  return server;
}

const withGithub = (federatedAuth: Record<string, unknown> = {}) =>
  serverWith({
    providers: [
      {
        id: 'github',
        authorizeUrl: `${GITHUB}/authorize`,
        tokenUrl: `${GITHUB}/token`,
        userInfoEndpoint: `${GITHUB}/userinfo`,
        clientId: 'github-client',
      },
    ],
    federatedAuth,
  });

const withGithubAndGitlab = (federatedAuth: Record<string, unknown> = {}) =>
  serverWith({
    providers: ['github', 'gitlab'].map((id) => {
      const origin = id === 'github' ? GITHUB : GITLAB;
      return {
        id,
        authorizeUrl: `${origin}/authorize`,
        tokenUrl: `${origin}/token`,
        userInfoEndpoint: `${origin}/userinfo`,
        clientId: `${id}-client`,
      };
    }),
    federatedAuth,
  });

/** Sign in with `form` on the sign-in page, then at each provider with its `upstreamCode`; the last response. */
async function submitSignIn(
  server: TestFetchServer,
  form: Record<string, string | string[]>,
  ...upstreamCodes: string[]
): Promise<Response> {
  const browser = new CookieJar();
  const page = await httpGet(
    server.handler,
    authorizePath({ client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, state: 's1' }),
    HOST,
    {},
    browser,
  );
  const pendingAuthId = inputValue(await page.text(), 'pending_auth_id') ?? '';
  let response = await postForm(
    server.handler,
    '/oauth/callback',
    { pending_auth_id: pendingAuthId, ...form },
    HOST,
    {},
    browser,
  );
  for (const upstreamCode of upstreamCodes) {
    const providerUrl = new URL(response.headers.get('location') ?? '');
    const providerId = providerUrl.origin === GITLAB ? 'gitlab' : 'github';
    const query = new URLSearchParams({ code: upstreamCode, state: providerUrl.searchParams.get('state') ?? '' });
    response = await httpGet(server.handler, `/oauth/provider/${providerId}/callback?${query}`, HOST, {}, browser);
  }
  return response;
}

/** The claims of the token a sign-in with {@link submitSignIn} mints. */
async function signIn(...signedIn: Parameters<typeof submitSignIn>): Promise<Record<string, unknown>> {
  const [server] = signedIn;
  const location = (await submitSignIn(...signedIn)).headers.get('location') ?? '';
  expect(location.startsWith(REDIRECT_URI)).toBe(true);
  const code = new URL(location).searchParams.get('code') ?? '';
  const { body } = await exchangeCode(server.handler, { code, clientId: CLIENT_ID, redirectUri: REDIRECT_URI }, HOST);
  return decodeJwtPayload(String(body['access_token']));
}

describe('local sign-in without a verifier', () => {
  it('marks the typed email as unverified in the token', async () => {
    const server = await serverWith({});
    const claims = await signIn(server, { email: 'nour@example.com' });

    expect(claims['email']).toBe('nour@example.com');
    expect(claims['email_verified']).toBe(false);
  });

  it('leaves the claim out of an email the authenticate verifier states, and marks a typed one unverified', async () => {
    const stating = await serverWith({
      authenticate: async () => ({ ok: true, claims: { email: 'account@example.com' } }),
    });
    const stated = await signIn(stating, { email: 'nour@example.com' });
    expect(stated['email']).toBe('account@example.com');
    expect(stated).not.toHaveProperty('email_verified');

    const silent = await serverWith({ authenticate: async () => ({ ok: true }) });
    expect(await signIn(silent, { email: 'nour@example.com' })).toMatchObject({
      email: 'nour@example.com',
      email_verified: false,
    });
  });

  it('names each user by the provider account linked by default, not the typed email', async () => {
    const server = await withGithub();
    const nour = await signIn(
      server,
      { federated: 'true', providers: 'github', email: 'shared@example.com' },
      'code-nour',
    );
    const omar = await signIn(
      server,
      { federated: 'true', providers: 'github', email: 'shared@example.com' },
      'code-omar',
    );

    expect(nour['sub']).toBe('gh|nour');
    expect(omar['sub']).toBe('gh|omar');
    expect(nour['email']).toBe('nour@example.com');
    expect(nour).not.toHaveProperty('email_verified');
    // GitHub does not say whether this one is verified
    expect(omar['email_verified']).toBe(false);
  });

  it('names each user by the provider account with requireEmail: false, not one shared subject', async () => {
    const server = await serverWith({
      requireEmail: false,
      providers: [
        {
          id: 'github',
          authorizeUrl: `${GITHUB}/authorize`,
          tokenUrl: `${GITHUB}/token`,
          userInfoEndpoint: `${GITHUB}/userinfo`,
          clientId: 'github-client',
        },
      ],
    });
    const nour = await signIn(server, { federated: 'true', providers: 'github' }, 'code-nour');
    const omar = await signIn(server, { federated: 'true', providers: 'github' }, 'code-omar');

    expect(nour['sub']).toBe('gh|nour');
    expect(omar['sub']).toBe('gh|omar');
  });

  it("with subjectFrom: 'email', names the user by the typed email, as 1.x did, and marks it unverified", async () => {
    const server = await withGithub({ subjectFrom: 'email' });
    const first = await signIn(
      server,
      { federated: 'true', providers: 'github', email: 'shared@example.com' },
      'code-nour',
    );
    const second = await signIn(
      server,
      { federated: 'true', providers: 'github', email: 'shared@example.com' },
      'code-omar',
    );

    expect(first['sub']).toBe(second['sub']);
    expect(first['email']).toBe('shared@example.com');
    expect(first['email_verified']).toBe(false);
  });

  it("with subjectFrom: 'provider', names each user by the provider account linked, not the typed email", async () => {
    const server = await withGithub({ subjectFrom: 'provider' });
    const nour = await signIn(
      server,
      { federated: 'true', providers: 'github', email: 'shared@example.com' },
      'code-nour',
    );
    const omar = await signIn(
      server,
      { federated: 'true', providers: 'github', email: 'shared@example.com' },
      'code-omar',
    );

    expect(nour['sub']).toBe('gh|nour');
    expect(omar['sub']).toBe('gh|omar');
    expect(nour['email']).toBe('nour@example.com');
    expect(nour).not.toHaveProperty('email_verified');
    // GitHub does not say whether this one is verified
    expect(omar['email_verified']).toBe(false);
  });

  it("with subjectFrom: 'provider', takes the email and name only from the provider that named the user", async () => {
    const server = await withGithubAndGitlab({ subjectFrom: 'provider' });
    const claims = await signIn(
      server,
      { federated: 'true', providers: ['github', 'gitlab'], email: 'shared@example.com' },
      'code-lina',
      'code-gitlab-omar',
    );

    expect(claims['sub']).toBe('gh|lina');
    expect(claims['email']).toBeUndefined();
    expect(claims['name']).toBeUndefined();
  });

  it("fills a missing name from a later provider with subjectFrom: 'email', as 1.x did", async () => {
    const server = await withGithubAndGitlab({ subjectFrom: 'email' });
    const claims = await signIn(
      server,
      { federated: 'true', providers: ['github', 'gitlab'], email: 'shared@example.com' },
      'code-lina',
      'code-gitlab-omar',
    );

    expect(claims['email']).toBe('shared@example.com');
    expect(claims['name']).toBe('Omar GitLab');
  });
});

describe('local sign-in with a verifier that links a provider', () => {
  const NOUR = { federated: 'true', providers: 'github', email: 'nour@example.com' };

  async function serverWithVerifier() {
    const authenticate = jest.fn(async () => ({
      ok: true,
      sub: 'desk-nour',
      claims: { team: 'design' },
      credentials: [{ key: 'crm', secret: 'crm-key', metadata: { workspace: 'design' } }],
    }));
    const server = await serverWith({
      authenticate,
      providers: [
        {
          id: 'github',
          authorizeUrl: `${GITHUB}/authorize`,
          tokenUrl: `${GITHUB}/token`,
          userInfoEndpoint: `${GITHUB}/userinfo`,
          clientId: 'github-client',
        },
      ],
    });
    const auth = server.instance.getScopes()[0].auth as unknown as LocalPrimaryAuth;
    const vault = auth.credentialVault;
    if (!vault) throw new Error('the server keeps no credential vault');
    const owner = credentialUserOwner({ sub: 'desk-nour', principalIssuer: auth.userStoreIssuer });
    return { server, vault, owner };
  }

  it('gives the token the claims the verifier returned', async () => {
    const { server } = await serverWithVerifier();

    expect(await signIn(server, NOUR, 'code-nour')).toMatchObject({ sub: 'desk-nour', team: 'design' });
  });

  it('keeps the credentials the verifier returned for this.credentials', async () => {
    const { server, vault, owner } = await serverWithVerifier();

    await signIn(server, NOUR, 'code-nour');

    expect(await vault.list(owner)).toEqual(['crm']);
    expect((await vault.get(owner, 'crm'))?.metadata).toEqual({ workspace: 'design' });
  });

  it('shows an error page and issues no code when the vault cannot be written', async () => {
    const { server, vault } = await serverWithVerifier();
    jest.spyOn(vault, 'startSession').mockRejectedValue(new Error('storage down'));

    const response = await submitSignIn(server, NOUR, 'code-nour');

    expect(response.status).toBe(500);
    expect(await response.text()).toContain('Could not start a new session');
  });
});
