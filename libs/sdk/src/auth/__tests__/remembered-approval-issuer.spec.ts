// Remote mode's remembered client approval and tool consent with a provider that names users from two issuers.
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { consentRecordUser, credentialUserOwner } from '@frontmcp/auth';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  approveClient,
  authorizePath,
  disposeServers,
  httpGet,
  inputValue,
  redirectParams,
  runProviderCallback,
} from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { type Scope } from '../../scope/scope.instance';
import { type LocalPrimaryAuth } from '../instances/instance.local-primary-auth';

@Tool({ name: 'whoami', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    return { sub: this.auth.user.sub };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [WhoAmITool] })
class DeskApp {}

const IDP = 'https://idp.example.com';
const PARTNER = 'https://partner.example.com';
const UPSTREAM_CLIENT_ID = 'desk-upstream';
const REDIRECT_URI = 'http://127.0.0.1:5555/cb';
const HOST = 'desk.example.com';
const SUBJECT = '1001';

type AuthConfig = NonNullable<FrontMcpConfigInput['auth']>;

let signIdToken: (claims: Record<string, unknown>) => Promise<string>;
let providerJwk: JWK;
let idTokenForNextExchange: string | undefined;
const realFetch = globalThis.fetch;
const servers: TestFetchServer[] = [];

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  providerJwk = { ...(await exportJWK(publicKey)), kid: 'idp-1', alg: 'RS256', use: 'sig' };
  signIdToken = (claims) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'idp-1' })
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== IDP) return realFetch(input, init);
    if (url.pathname === '/token') {
      return Response.json({
        access_token: 'idp-access-token',
        token_type: 'Bearer',
        expires_in: 3600,
        ...(idTokenForNextExchange ? { id_token: idTokenForNextExchange } : {}),
      });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await disposeServers(servers);
});

async function remoteServer(
  consent?: { enabled: boolean },
  tenant?: string,
): Promise<{ server: TestFetchServer; scope: Scope }> {
  const server = await createTestFetchServer({
    info: { name: 'remote-desk', version: '1.0.0' },
    apps: [DeskApp],
    auth: {
      mode: 'remote',
      provider: IDP,
      clientId: UPSTREAM_CLIENT_ID,
      clientSecret: 'upstream-secret',
      providerConfig: {
        id: 'idp',
        jwks: { keys: [providerJwk] },
        additionalIssuers: [PARTNER],
        discoveryEnabled: false,
        ...(tenant && { forwardClaims: [tenant] }),
      },
      ...(tenant && { tenant }),
      ...(consent && { consent }),
    } as AuthConfig,
  });
  servers.push(server);
  return { server, scope: server.instance.getScopes()[0] as Scope };
}

async function registerClient(server: TestFetchServer): Promise<string> {
  const registration = await server.handler(
    new Request(`http://${HOST}/oauth/register`, {
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: 'none' }),
    }),
  );
  expect(registration.status).toBe(201);
  return String(((await registration.json()) as Record<string, unknown>)['client_id']);
}

/** Sign `clientId` in for the user `issuer` names `SUBJECT`; returns the page the provider callback answers with. */
async function signIn(
  scope: Scope,
  server: TestFetchServer,
  clientId: string,
  issuer: string,
  claims: Record<string, unknown> = {},
): Promise<Response> {
  const authorize = await httpGet(
    server.handler,
    authorizePath({ client_id: clientId, redirect_uri: REDIRECT_URI, scope: 'openid', state: 'client-state' }),
    HOST,
  );
  expect(authorize.status).toBe(302);
  const state = redirectParams(authorize).get('state') ?? '';
  idTokenForNextExchange = await signIdToken({ iss: issuer, aud: UPSTREAM_CLIENT_ID, sub: SUBJECT, ...claims });
  return runProviderCallback(scope, 'idp', { code: 'idp-code', state }, HOST);
}

function isCodeRedirect(response: Response): boolean {
  return response.status === 302 && redirectParams(response).has('code');
}

/** Submit the consent page with its first tool selected. */
async function submitConsent(scope: Scope, page: Response): Promise<Response> {
  expect(page.status).toBe(200);
  const html = await page.text();
  return runProviderCallback(scope, '_consent', {}, HOST, {
    consent_session: inputValue(html, 'consent_session') ?? '',
    consent_submitted: '1',
    tools: /name="tools" value="([^"]+)"/.exec(html)?.[1] ?? '',
    csrf: inputValue(html, 'csrf') ?? '',
  });
}

function localAuthOf(scope: Scope): LocalPrimaryAuth {
  return scope.auth as unknown as LocalPrimaryAuth;
}

describe('remembered client approval with a provider of more than one issuer', () => {
  it('belongs to the user of the issuer that approved it', async () => {
    const { server, scope } = await remoteServer();
    const clientId = await registerClient(server);

    expect(isCodeRedirect(await approveClient(scope, await signIn(scope, server, clientId, PARTNER), HOST))).toBe(true);
    expect(isCodeRedirect(await signIn(scope, server, clientId, PARTNER))).toBe(true);

    const ownIssuerUser = await signIn(scope, server, clientId, IDP);
    expect(ownIssuerUser.status).toBe(200);
    expect(await ownIssuerUser.text()).toContain('Approve this app');
  });

  it("is kept for the provider's own issuer under the subject alone, as before", async () => {
    const { server, scope } = await remoteServer();
    const clientId = await registerClient(server);

    expect(isCodeRedirect(await approveClient(scope, await signIn(scope, server, clientId, IDP), HOST))).toBe(true);

    expect(await localAuthOf(scope).clientApprovalStore.get(SUBJECT, clientId, 'loopback')).toEqual(
      expect.objectContaining({ userSub: SUBJECT, clientId, destination: 'loopback' }),
    );
    expect(isCodeRedirect(await signIn(scope, server, clientId, IDP))).toBe(true);
    expect((await signIn(scope, server, clientId, PARTNER)).status).toBe(200);
  });

  it("an approval remembered under the subject alone counts only for the provider's own issuer", async () => {
    const { server, scope } = await remoteServer();
    const clientId = await registerClient(server);
    await localAuthOf(scope).clientApprovalStore.set({
      userSub: SUBJECT,
      clientId,
      destination: 'loopback',
      selectedToolIds: [],
      seenToolIds: [],
      updatedAt: Date.now(),
    });

    expect(isCodeRedirect(await signIn(scope, server, clientId, IDP))).toBe(true);
    const otherIssuerUser = await signIn(scope, server, clientId, PARTNER);
    expect(otherIssuerUser.status).toBe(200);
    expect(await otherIssuerUser.text()).toContain('Approve this app');
  });

  it('keeps the user of another issuer under its issuer and subject', async () => {
    const { server, scope } = await remoteServer();
    const clientId = await registerClient(server);

    await approveClient(scope, await signIn(scope, server, clientId, PARTNER), HOST);

    const partnerUser = credentialUserOwner({ sub: SUBJECT, principalIssuer: PARTNER });
    expect(await localAuthOf(scope).clientApprovalStore.get(partnerUser, clientId, 'loopback')).toEqual(
      expect.objectContaining(consentRecordUser(partnerUser)),
    );
    expect(await localAuthOf(scope).clientApprovalStore.get(SUBJECT, clientId, 'loopback')).toBeNull();
  });
});

describe('remembered tool consent with a provider of more than one issuer', () => {
  it('belongs to the user of the issuer that consented', async () => {
    const { server, scope } = await remoteServer({ enabled: true });
    const clientId = await registerClient(server);

    expect(isCodeRedirect(await submitConsent(scope, await signIn(scope, server, clientId, PARTNER)))).toBe(true);
    expect(isCodeRedirect(await signIn(scope, server, clientId, PARTNER))).toBe(true);

    const ownIssuerUser = await signIn(scope, server, clientId, IDP);
    expect(ownIssuerUser.status).toBe(200);
    expect(await ownIssuerUser.text()).toContain('name="tools"');
  });

  it("is reused for the provider's own issuer", async () => {
    const { server, scope } = await remoteServer({ enabled: true });
    const clientId = await registerClient(server);

    expect(isCodeRedirect(await submitConsent(scope, await signIn(scope, server, clientId, IDP)))).toBe(true);

    expect(isCodeRedirect(await signIn(scope, server, clientId, IDP))).toBe(true);
    expect((await signIn(scope, server, clientId, PARTNER)).status).toBe(200);
  });
});

describe('remembered approval and consent with `auth.tenant`', () => {
  const ACME = { org_id: 'acme' };

  it('are kept for the user of the tenant their token names', async () => {
    const { server, scope } = await remoteServer({ enabled: true }, 'org_id');
    const clientId = await registerClient(server);

    expect(isCodeRedirect(await submitConsent(scope, await signIn(scope, server, clientId, IDP, ACME)))).toBe(true);

    const acmeUser = credentialUserOwner({ sub: SUBJECT, tenantId: 'acme' });
    const { consentStore, clientApprovalStore } = localAuthOf(scope);
    for (const store of [consentStore, clientApprovalStore]) {
      expect(await store.get(acmeUser, clientId, 'loopback')).toEqual(
        expect.objectContaining(consentRecordUser(acmeUser)),
      );
    }
    expect(isCodeRedirect(await signIn(scope, server, clientId, IDP, ACME))).toBe(true);
  });
});

describe('a sign-in kept from before the issuer was recorded, with a provider of more than one issuer', () => {
  /** The page of a partner sign-in whose session has lost the issuer that named its user. */
  async function pageWithoutIssuer(scope: Scope, page: Response): Promise<string> {
    expect(page.status).toBe(200);
    const html = await page.text();
    const sessions = localAuthOf(scope).federatedSessionStore;
    const session = await sessions?.get(inputValue(html, 'consent_session') ?? '');
    if (!sessions || !session) throw new Error('The sign-in has no federated session');
    delete session.userInfo.subjectIssuer;
    delete session.userInfo.subjectOrigin;
    await sessions.update(session);
    return html;
  }

  it('refuses the client approval before remembering it', async () => {
    const { server, scope } = await remoteServer();
    const clientId = await registerClient(server);
    const html = await pageWithoutIssuer(scope, await signIn(scope, server, clientId, PARTNER));

    const submitted = await approveClient(scope, new Response(html, { status: 200 }), HOST);

    expect(submitted.status).toBe(400);
    expect(await submitted.text()).toContain('Sign in again');
    expect(await localAuthOf(scope).clientApprovalStore.get(SUBJECT, clientId, 'loopback')).toBeNull();
    const ownIssuerUser = await signIn(scope, server, clientId, IDP);
    expect(await ownIssuerUser.text()).toContain('Approve this app');
  });

  it('refuses the tool consent before remembering it', async () => {
    const { server, scope } = await remoteServer({ enabled: true });
    const clientId = await registerClient(server);
    const html = await pageWithoutIssuer(scope, await signIn(scope, server, clientId, PARTNER));

    const submitted = await submitConsent(scope, new Response(html, { status: 200 }));

    expect(submitted.status).toBe(400);
    expect(await submitted.text()).toContain('Sign in again');
    expect(await localAuthOf(scope).consentStore.get(SUBJECT, clientId, 'loopback')).toBeNull();
    expect(await localAuthOf(scope).clientApprovalStore.get(SUBJECT, clientId, 'loopback')).toBeNull();
  });
});
