/**
 * OAuth Callback Flow Tests
 *
 * Focused coverage for the email-requirement opt-out at /oauth/callback (#468).
 * When `auth.requireEmail` is false, a single-operator local login should mint
 * an authorization code without an email by deriving a stable anonymous `sub`.
 * Default behavior (email required) must remain unchanged.
 */
import 'reflect-metadata';

import {
  CredentialsAccessorImpl,
  generatePkceChallenge,
  SessionCredentialVault,
  type LoginRenderContext,
} from '@frontmcp/auth';
import { z } from '@frontmcp/lazy-zod';
import { MemoryStorageAdapter, sha256Hex } from '@frontmcp/utils';

import { createMockHttpRequest, createMockScopeEntry, runFlowStages } from '../../../__test-utils__';
import { bindSignin, signinCookie } from '../../../__test-utils__/helpers/oauth-flow.helpers';
import { HttpHtmlSchema, httpInputSchema, HttpRedirectSchema, type FlowMetadata } from '../../../common';
import { resolveRequestSub } from '../../credentials/credentials.providers';
import { LocalPrimaryAuth } from '../../instances/instance.local-primary-auth';
import OauthCallbackFlow from '../oauth.callback.flow';

function createCallbackMetadata(): FlowMetadata<'oauth:callback'> {
  const outputSchema = z.union([HttpRedirectSchema, HttpHtmlSchema]);
  return {
    name: 'oauth:callback',
    plan: {
      pre: ['parseInput', 'validatePendingAuth'],
      execute: ['handleIncrementalAuth', 'handleFederatedAuth', 'createAuthorizationCode', 'redirectToClient'],
    },
    inputSchema: httpInputSchema,
    outputSchema,
    access: 'public',
    middleware: { method: 'GET', path: '/oauth/callback' },
  } as FlowMetadata<'oauth:callback'>;
}

/**
 * Seed a pending authorization in the scope's auth store and return its id.
 * The mock auth exposes a real InMemoryAuthorizationStore as `authorizationStore`.
 */
async function seedPendingAuth(scope: any): Promise<string> {
  const store = scope.auth.authorizationStore;
  const pkce = generatePkceChallenge('a'.repeat(64));
  const pending = store.createPendingRecord({
    clientId: 'local-client',
    redirectUri: 'http://127.0.0.1:54321/callback',
    scopes: ['openid'],
    pkce,
    state: 'xyz',
  });
  await store.storePendingAuthorization(bindSignin(pending, pending.id));
  return pending.id;
}

describe('OAuth Callback Flow — email opt-out (#468)', () => {
  it('rejects a non-incremental login with no email by default (requireEmail defaults to true)', async () => {
    const scope = createMockScopeEntry({ auth: { mode: 'local' } as any });
    const pendingAuthId = await seedPendingAuth(scope);

    const input = createMockHttpRequest({
      headers: { cookie: signinCookie(pendingAuthId) },
      method: 'GET',
      path: '/oauth/callback',
      query: { pending_auth_id: pendingAuthId }, // no email
    });

    const flow = new OauthCallbackFlow(createCallbackMetadata(), input as any, scope, jest.fn(), new Map());
    const { output } = await runFlowStages(flow, ['parseInput', 'validatePendingAuth']);

    // Historical behavior: 400 HTML "Email is required"
    expect(output?.kind).toBe('html');
    expect(output?.status).toBe(400);
    expect(String(output?.body)).toContain('Email is required');
  });

  it('mints a code (no 400) without an email when requireEmail is false', async () => {
    const scope = createMockScopeEntry({
      auth: { mode: 'local', requireEmail: false, anonymousSubject: 'local-operator' } as any,
    });
    const pendingAuthId = await seedPendingAuth(scope);

    const input = createMockHttpRequest({
      headers: { cookie: signinCookie(pendingAuthId) },
      method: 'GET',
      path: '/oauth/callback',
      query: { pending_auth_id: pendingAuthId }, // no email
    });

    const flow = new OauthCallbackFlow(createCallbackMetadata(), input as any, scope, jest.fn(), new Map());
    const { output, state } = await runFlowStages(flow, ['parseInput', 'validatePendingAuth']);

    // No error page — validatePendingAuth completed and set a stable userSub.
    expect(output).toBeUndefined();
    expect(typeof state.userSub).toBe('string');
    expect(state.userSub.length).toBeGreaterThan(0);
    // clientId/redirectUri/codeChallenge are required to mint a code downstream.
    expect(state.clientId).toBe('local-client');
    expect(state.codeChallenge).toBeDefined();
  });

  it('derives a STABLE anonymous sub from anonymousSubject (deterministic across logins)', async () => {
    const mk = async () => {
      const scope = createMockScopeEntry({
        auth: { mode: 'local', requireEmail: false, anonymousSubject: 'operator-1' } as any,
      });
      const pendingAuthId = await seedPendingAuth(scope);
      const input = createMockHttpRequest({
        headers: { cookie: signinCookie(pendingAuthId) },
        method: 'GET',
        path: '/oauth/callback',
        query: { pending_auth_id: pendingAuthId },
      });
      const flow = new OauthCallbackFlow(createCallbackMetadata(), input as any, scope, jest.fn(), new Map());
      const { state } = await runFlowStages(flow, ['parseInput', 'validatePendingAuth']);
      return state.userSub as string;
    };

    const subA = await mk();
    const subB = await mk();
    expect(subA).toBe(subB);

    // A different subject yields a different sub.
    const scope = createMockScopeEntry({
      auth: { mode: 'local', requireEmail: false, anonymousSubject: 'operator-2' } as any,
    });
    const pendingAuthId = await seedPendingAuth(scope);
    const input = createMockHttpRequest({
      headers: { cookie: signinCookie(pendingAuthId) },
      method: 'GET',
      path: '/oauth/callback',
      query: { pending_auth_id: pendingAuthId },
    });
    const flow = new OauthCallbackFlow(createCallbackMetadata(), input as any, scope, jest.fn(), new Map());
    const { state } = await runFlowStages(flow, ['parseInput', 'validatePendingAuth']);
    expect(state.userSub).not.toBe(subA);
  });

  it('still derives a sub from email when one is provided (requireEmail false does not override email)', async () => {
    const scope = createMockScopeEntry({
      auth: { mode: 'local', requireEmail: false } as any,
    });
    const pendingAuthId = await seedPendingAuth(scope);
    const input = createMockHttpRequest({
      headers: { cookie: signinCookie(pendingAuthId) },
      method: 'GET',
      path: '/oauth/callback',
      query: { pending_auth_id: pendingAuthId, email: 'user@example.com' },
    });
    const flow = new OauthCallbackFlow(createCallbackMetadata(), input as any, scope, jest.fn(), new Map());
    const { output, state } = await runFlowStages(flow, ['parseInput', 'validatePendingAuth']);
    expect(output).toBeUndefined();
    expect(typeof state.userSub).toBe('string');
  });
});

describe('OAuth Callback Flow — custom authenticate() (Checkpoint 3a)', () => {
  it('on ok:true derives sub + stashes custom claims and proceeds (no email required)', async () => {
    const authenticate = jest.fn().mockResolvedValue({
      ok: true,
      sub: 'verified-user-1',
      claims: { tenantId: 'acme', plan: 'pro' },
    });
    const scope = createMockScopeEntry({
      auth: { mode: 'local', authenticate } as any,
    });
    const pendingAuthId = await seedPendingAuth(scope);

    const input = createMockHttpRequest({
      headers: { cookie: signinCookie(pendingAuthId) },
      method: 'GET',
      path: '/oauth/callback',
      // No email — authenticate() bypasses the email requirement.
      query: { pending_auth_id: pendingAuthId, apiKey: 'secret-123' },
    });

    const flow = new OauthCallbackFlow(createCallbackMetadata(), input as any, scope, jest.fn(), new Map());
    const { output, state } = await runFlowStages(flow, ['parseInput', 'validatePendingAuth']);

    // Verifier was called with the submitted (non-reserved) login fields.
    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(authenticate.mock.calls[0][0]).toEqual({ fields: { apiKey: 'secret-123' } });
    // No error page; sub comes from the verifier; claims are stashed for the token.
    expect(output).toBeUndefined();
    expect(state.userSub).toBe('verified-user-1');
    expect(state.customClaims).toEqual({ tenantId: 'acme', plan: 'pro' });
  });

  describe('the email and name of the user', () => {
    /** Signs in with `query`, and answers the state of the flow. */
    async function profileOf(auth: Record<string, unknown>, query: Record<string, string>) {
      const scope = createMockScopeEntry({ auth: { mode: 'local', ...auth } as any });
      const pendingAuthId = await seedPendingAuth(scope);
      const input = createMockHttpRequest({
        headers: { cookie: signinCookie(pendingAuthId) },
        method: 'GET',
        path: '/oauth/callback',
        query: { pending_auth_id: pendingAuthId, ...query },
      });
      const flow = new OauthCallbackFlow(createCallbackMetadata(), input as any, scope, jest.fn(), new Map());
      const { state } = await runFlowStages(flow, ['parseInput', 'validatePendingAuth']);
      return { userSub: state.userSub, email: state.email, name: state.name, customClaims: state.customClaims };
    }

    const submission = { apiKey: 'k', email: 'dana@example.com', name: 'Dana' };
    const apiKey = { type: 'password', label: 'API key' };

    it('are the ones authenticate() returns among its claims', async () => {
      const authenticate = async () => ({
        ok: true,
        sub: 'u1',
        claims: { email: 'd.reed@example.com', name: 'Dana Reed', plan: 'pro' },
      });
      await expect(profileOf({ authenticate }, submission)).resolves.toEqual({
        userSub: 'u1',
        email: 'd.reed@example.com',
        name: 'Dana Reed',
        customClaims: { plan: 'pro' },
      });
    });

    it('are the typed ones of the form without them, the email with `email_verified: false`', async () => {
      const authenticate = async () => ({ ok: true, sub: 'u1' });
      const typed = { userSub: 'u1', email: 'dana@example.com', customClaims: { email_verified: false } };
      await expect(profileOf({ authenticate }, submission)).resolves.toEqual({ ...typed, name: 'Dana' });
      const login = { fields: { apiKey, email: { type: 'email', label: 'Email' } } };
      await expect(profileOf({ authenticate, login }, submission)).resolves.toEqual({ ...typed, name: undefined });
    });

    it('are left out where the form has no such fields', async () => {
      const authenticate = async () => ({ ok: true, sub: 'u1' });
      await expect(profileOf({ authenticate, login: { fields: { apiKey } } }, submission)).resolves.toEqual({
        userSub: 'u1',
        email: undefined,
        name: undefined,
        customClaims: undefined,
      });
    });
  });

  it('excludes reserved OAuth/flow-control params from the fields passed to authenticate()', async () => {
    const authenticate = jest.fn().mockResolvedValue({ ok: true, sub: 'u2' });
    const scope = createMockScopeEntry({ auth: { mode: 'local', authenticate } as any });
    const pendingAuthId = await seedPendingAuth(scope);

    const input = createMockHttpRequest({
      headers: { cookie: signinCookie(pendingAuthId) },
      method: 'GET',
      path: '/oauth/callback',
      query: {
        pending_auth_id: pendingAuthId,
        // Reserved OAuth / flow-control params that must NOT reach the verifier.
        scope: 'read',
        client_id: 'x',
        redirect_uri: 'http://x/cb',
        code: 'abc',
        csrf: 'c',
        // A legitimate custom login field.
        apiKey: 'k',
      },
    });
    const flow = new OauthCallbackFlow(createCallbackMetadata(), input as any, scope, jest.fn(), new Map());
    await runFlowStages(flow, ['parseInput', 'validatePendingAuth']);

    const fields = authenticate.mock.calls[0][0].fields as Record<string, string>;
    expect(fields).toEqual({ apiKey: 'k' });
    expect(fields['scope']).toBeUndefined();
    expect(fields['client_id']).toBeUndefined();
    expect(fields['redirect_uri']).toBeUndefined();
    expect(fields['code']).toBeUndefined();
    expect(fields['pending_auth_id']).toBeUndefined();
  });

  it('on ok:false re-renders the login page with the error message (does not proceed)', async () => {
    const authenticate = jest.fn().mockResolvedValue({ ok: false, message: 'Invalid API key', retryField: 'apiKey' });
    const scope = createMockScopeEntry({
      auth: {
        mode: 'local',
        authenticate,
        login: {
          fields: { account: { type: 'text', label: 'Account' }, apiKey: { type: 'password', label: 'API Key' } },
        },
      } as any,
    });
    const pendingAuthId = await seedPendingAuth(scope);

    const input = createMockHttpRequest({
      headers: { cookie: signinCookie(pendingAuthId) },
      method: 'GET',
      path: '/oauth/callback',
      query: { pending_auth_id: pendingAuthId, account: 'acme', apiKey: 'wrong' },
    });
    const flow = new OauthCallbackFlow(createCallbackMetadata(), input as any, scope, jest.fn(), new Map());
    const { output, state } = await runFlowStages(flow, ['parseInput', 'validatePendingAuth']);

    // The flow responds with the re-rendered login page (HTML 200), not a redirect.
    expect(output?.kind).toBe('html');
    expect(String(output?.body)).toContain('Invalid API key');
    expect(String(output?.body)).toContain('name="apiKey"');
    // Submitted values are preserved on the re-render, except a password (#263).
    expect(String(output?.body)).toContain('value="acme"');
    expect(String(output?.body)).not.toContain('value="wrong"');
    // No subject derived — login did not complete.
    expect(state.userSub).toBeUndefined();
  });

  it('gives a login.render page shown again the redirect_uri and the form-action source it needs (#1477)', async () => {
    const authenticate = jest.fn().mockResolvedValue({ ok: false, message: 'Invalid API key' });
    const render = jest.fn((ctx: LoginRenderContext) => `<html>${ctx.error}</html>`);
    const scope = createMockScopeEntry({ auth: { mode: 'local', authenticate, login: { render } } as any });
    const pendingAuthId = await seedPendingAuth(scope);

    const input = createMockHttpRequest({
      headers: { cookie: signinCookie(pendingAuthId) },
      method: 'GET',
      path: '/oauth/callback',
      query: { pending_auth_id: pendingAuthId, apiKey: 'wrong' },
    });
    const flow = new OauthCallbackFlow(createCallbackMetadata(), input as any, scope, jest.fn(), new Map());
    const { output } = await runFlowStages(flow, ['parseInput', 'validatePendingAuth']);

    expect(output?.kind).toBe('html');
    expect(render).toHaveBeenCalledWith(
      expect.objectContaining({
        redirectUri: 'http://127.0.0.1:54321/callback',
        formTargets: ['http://127.0.0.1:54321'],
      }),
    );
    expect((output as { headers: Record<string, string> }).headers['Content-Security-Policy']).toBeUndefined();
  });

  it('derives sub from the per-account subject strategy when no explicit sub is returned', async () => {
    const authenticate = jest.fn().mockResolvedValue({ ok: true }); // no sub
    const mk = async () => {
      const scope = createMockScopeEntry({
        auth: {
          mode: 'local',
          authenticate,
          login: { subject: { fromField: 'account', strategy: 'per-account' } },
        } as any,
      });
      const pendingAuthId = await seedPendingAuth(scope);
      const input = createMockHttpRequest({
        headers: { cookie: signinCookie(pendingAuthId) },
        method: 'GET',
        path: '/oauth/callback',
        query: { pending_auth_id: pendingAuthId, account: 'acct-42' },
      });
      const flow = new OauthCallbackFlow(createCallbackMetadata(), input as any, scope, jest.fn(), new Map());
      const { state } = await runFlowStages(flow, ['parseInput', 'validatePendingAuth']);
      return state.userSub as string;
    };
    const subA = await mk();
    const subB = await mk();
    // Same account → same stable sub.
    expect(subA).toBeTruthy();
    expect(subB).toBe(subA);
  });

  async function subjectOfLogin(auth: Record<string, unknown>, query: Record<string, string>): Promise<string> {
    const scope = createMockScopeEntry({ auth: { mode: 'local', ...auth } as any });
    const pendingAuthId = await seedPendingAuth(scope);
    const input = createMockHttpRequest({
      headers: { cookie: signinCookie(pendingAuthId) },
      method: 'GET',
      path: '/oauth/callback',
      query: { pending_auth_id: pendingAuthId, ...query },
    });
    const flow = new OauthCallbackFlow(createCallbackMetadata(), input as any, scope, jest.fn(), new Map());
    const { state } = await runFlowStages(flow, ['parseInput', 'validatePendingAuth']);
    return state.userSub as string;
  }

  it('gives each login a fresh subject under the default per-session strategy when no sub is returned', async () => {
    const authenticate = jest.fn().mockResolvedValue({ ok: true });

    const subA = await subjectOfLogin({ authenticate }, { account: 'alice' });
    const subB = await subjectOfLogin({ authenticate }, { account: 'bob' });
    const operatorSub = await subjectOfLogin({ requireEmail: false }, {});

    expect(subA).toBeTruthy();
    expect(subB).toBeTruthy();
    expect(subB).not.toBe(subA);
    expect([subA, subB]).not.toContain(operatorSub);
  });

  it('gives each login a fresh subject under per-session even when a fromField is named', async () => {
    const authenticate = jest.fn().mockResolvedValue({ ok: true });
    const login = { subject: { fromField: 'account', strategy: 'per-session' } };

    const subA = await subjectOfLogin({ authenticate, login }, { account: 'alice' });
    const subB = await subjectOfLogin({ authenticate, login }, { account: 'alice' });

    expect(subB).not.toBe(subA);
  });

  it('gives a per-account login without a value for fromField a fresh subject', async () => {
    const authenticate = jest.fn().mockResolvedValue({ ok: true });
    const login = { subject: { fromField: 'account', strategy: 'per-account' } };

    const subA = await subjectOfLogin({ authenticate, login }, {});
    const subB = await subjectOfLogin({ authenticate, login }, {});

    expect(subA).toBeTruthy();
    expect(subB).not.toBe(subA);
  });

  it('gives different accounts different subjects under per-account', async () => {
    const authenticate = jest.fn().mockResolvedValue({ ok: true });
    const login = { subject: { fromField: 'account', strategy: 'per-account' } };

    const subA = await subjectOfLogin({ authenticate, login }, { account: 'alice' });
    const subB = await subjectOfLogin({ authenticate, login }, { account: 'bob' });

    expect(subB).not.toBe(subA);
  });

  it('gives one subject to an account written in capitals and in small letters with ignoreCase', async () => {
    const authenticate = jest.fn().mockResolvedValue({ ok: true });
    const subject = { fromField: 'email', strategy: 'per-account' };
    const ignoringCase = { subject: { ...subject, ignoreCase: true } };

    const typed = await subjectOfLogin({ authenticate, login: ignoringCase }, { email: 'Ana@Example.com' });
    const lower = await subjectOfLogin({ authenticate, login: ignoringCase }, { email: 'ana@example.com' });

    expect(typed).toBe(lower);
    // The subject of an account written in small letters is the same without the option
    await expect(subjectOfLogin({ authenticate, login: { subject } }, { email: 'ana@example.com' })).resolves.toBe(
      lower,
    );
  });

  it('makes a per-account subject from the value as it was submitted', async () => {
    const authenticate = jest.fn().mockResolvedValue({ ok: true });
    const login = { subject: { fromField: 'account', strategy: 'per-account' } };
    const hash = sha256Hex(' Acct-42 ');

    const subject = await subjectOfLogin({ authenticate, login }, { account: ' Acct-42 ' });

    expect(subject.replaceAll('-', '')).toBe(hash.slice(0, 32));
  });

  it('captures credentials returned by authenticate() into flow state (Checkpoint 3b)', async () => {
    const authenticate = jest.fn().mockResolvedValue({
      ok: true,
      sub: 'cred-user-1',
      credentials: [
        { key: 'acme', secret: 'sk-acme', metadata: { region: 'us' } },
        // Malformed entries must be dropped.
        { key: 'bad' }, // no secret
        { secret: 'orphan' }, // no key
      ],
    });
    const scope = createMockScopeEntry({ auth: { mode: 'local', authenticate } as any });
    const pendingAuthId = await seedPendingAuth(scope);

    const input = createMockHttpRequest({
      headers: { cookie: signinCookie(pendingAuthId) },
      method: 'GET',
      path: '/oauth/callback',
      query: { pending_auth_id: pendingAuthId, apiKey: 'k' },
    });
    const flow = new OauthCallbackFlow(createCallbackMetadata(), input as any, scope, jest.fn(), new Map());
    const { state } = await runFlowStages(flow, ['parseInput', 'validatePendingAuth']);

    // Only the well-formed credential is captured for downstream persistence.
    expect(state.credentials).toEqual([{ key: 'acme', secret: 'sk-acme', metadata: { region: 'us' } }]);
  });

  it('a throwing verifier is handled cleanly (re-render, no crash)', async () => {
    const authenticate = jest.fn().mockRejectedValue(new Error('upstream down'));
    const scope = createMockScopeEntry({ auth: { mode: 'local', authenticate } as any });
    const pendingAuthId = await seedPendingAuth(scope);
    const input = createMockHttpRequest({
      headers: { cookie: signinCookie(pendingAuthId) },
      method: 'GET',
      path: '/oauth/callback',
      query: { pending_auth_id: pendingAuthId, apiKey: 'k' },
    });
    const flow = new OauthCallbackFlow(createCallbackMetadata(), input as any, scope, jest.fn(), new Map());
    const { output } = await runFlowStages(flow, ['parseInput', 'validatePendingAuth']);
    // Falls back to a generic failure page, never a 500/throw.
    expect(output?.kind).toBe('html');
    expect(String(output?.body)).toContain('Authentication failed');
  });
});

describe('OAuth Callback Flow — the session credential vault at sign-in', () => {
  const SUBJECT = 'signed-in-user';
  const ISSUER = 'https://mcp.example.com';

  async function signIn(authenticateResult: Record<string, unknown>, authOptions: Record<string, unknown> = {}) {
    const adapter = new MemoryStorageAdapter();
    await adapter.connect();
    const vault = new SessionCredentialVault({ storage: adapter, pepper: 'callback-vault-pepper-32-bytes-min' });
    const authenticate = jest.fn().mockResolvedValue(authenticateResult);
    const scope = createMockScopeEntry({ auth: { mode: 'local', authenticate, ...authOptions } as any });
    Object.assign(scope.auth, {
      credentialVault: vault,
      createAuthorizationCode: jest.fn(async () => 'minted-code'),
      // The access token's claims and issuer, as LocalPrimaryAuth builds them
      accessTokenClaims: LocalPrimaryAuth.prototype.accessTokenClaims,
      issuerFor: () => ISSUER,
    });
    const run = async () => {
      const pendingAuthId = await seedPendingAuth(scope);
      const input = createMockHttpRequest({
        headers: { cookie: signinCookie(pendingAuthId) },
        method: 'GET',
        path: '/oauth/callback',
        query: { pending_auth_id: pendingAuthId, apiKey: 'k' },
      });
      const flow = new OauthCallbackFlow(createCallbackMetadata(), input as any, scope, jest.fn(), new Map());
      return runFlowStages(flow, [
        'parseInput',
        'validatePendingAuth',
        'handleIncrementalAuth',
        'handleFederatedAuth',
        'createAuthorizationCode',
      ]);
    };
    return { vault, adapter, run };
  }

  it('a sign-in that stores no credential empties a vault a mid-session connect created', async () => {
    const { vault, adapter, run } = await signIn({ ok: true, sub: SUBJECT });
    const connectedVaultId = await vault.ensureVault(SUBJECT);
    await vault.store(SUBJECT, connectedVaultId, 'github', { secret: 'gh-token' });

    const { state } = await run();

    expect(state.authorizationCode).toBe('minted-code');
    expect(await vault.getVaultId(SUBJECT)).not.toBe(connectedVaultId);
    expect(await vault.list(SUBJECT)).toEqual([]);
    expect(await vault.get(SUBJECT, 'github')).toBeUndefined();
    await adapter.disconnect();
  });

  it('refuses a sign-in that stores no credential when the old vault cannot be rotated, and mints no code', async () => {
    const { vault, adapter, run } = await signIn({ ok: true, sub: SUBJECT });
    const connectedVaultId = await vault.ensureVault(SUBJECT);
    await vault.store(SUBJECT, connectedVaultId, 'github', { secret: 'gh-token' });
    jest.spyOn(adapter, 'set').mockRejectedValue(new Error('storage down'));

    const { state, output } = await run();

    expect(state.authorizationCode).toBeUndefined();
    expect(output?.status).toBe(500);
    expect(String(output?.body)).toContain('Could not start a new session');
    await adapter.disconnect();
  });

  it('a sign-in that stores no credential creates no vault for a subject without one', async () => {
    const { vault, adapter, run } = await signIn({ ok: true, sub: SUBJECT });

    await run();

    expect(await vault.getVaultId(SUBJECT)).toBeUndefined();
    await adapter.disconnect();
  });

  it('a sign-in that returns credentials still starts a fresh vault holding only them', async () => {
    const { vault, adapter, run } = await signIn({
      ok: true,
      sub: SUBJECT,
      credentials: [{ key: 'acme', secret: 'sk-acme' }],
    });
    const connectedVaultId = await vault.ensureVault(SUBJECT);
    await vault.store(SUBJECT, connectedVaultId, 'github', { secret: 'gh-token' });

    await run();

    expect(await vault.getVaultId(SUBJECT)).not.toBe(connectedVaultId);
    expect(await vault.list(SUBJECT)).toEqual(['acme']);
    expect(await vault.get(SUBJECT, 'acme')).toEqual({ secret: 'sk-acme' });
    await adapter.disconnect();
  });

  it('keeps the credentials of a sign-in with auth.tenant for the caller in that tenant', async () => {
    const { vault, adapter, run } = await signIn(
      { ok: true, sub: SUBJECT, claims: { org: 'acme' }, credentials: [{ key: 'crm', secret: 'sk-acme' }] },
      { tenant: 'org' },
    );

    await run();

    const credentialsOf = (tenant?: string) => {
      const user = { iss: ISSUER, sub: SUBJECT };
      const ctx = { authInfo: { user, extra: { user, ...(tenant !== undefined && { tenant }) } } } as never;
      return new CredentialsAccessorImpl({
        vault,
        resolveSub: () => resolveRequestSub(ctx),
        signingSecret: 's',
        basePath: '/',
      });
    };
    await expect(credentialsOf('acme').get('crm')).resolves.toEqual({ secret: 'sk-acme' });
    await expect(credentialsOf('globex').get('crm')).resolves.toBeUndefined();
    await expect(credentialsOf().get('crm')).resolves.toBeUndefined();
    await adapter.disconnect();
  });

  it('keeps the credentials for the tenant a resolver reads from sub_id, as the issued token names it', async () => {
    const { vault, adapter, run } = await signIn(
      { ok: true, sub: SUBJECT, credentials: [{ key: 'crm', secret: 'sk-own' }] },
      { tenant: 'sub_id.id' },
    );

    await run();

    const credentialsOf = (tenant?: string) => {
      const user = { iss: ISSUER, sub: SUBJECT };
      const ctx = { authInfo: { user, extra: { user, ...(tenant !== undefined && { tenant }) } } } as never;
      return new CredentialsAccessorImpl({
        vault,
        resolveSub: () => resolveRequestSub(ctx),
        signingSecret: 's',
        basePath: '/',
      });
    };
    await expect(credentialsOf(SUBJECT).get('crm')).resolves.toEqual({ secret: 'sk-own' });
    await expect(credentialsOf().get('crm')).resolves.toBeUndefined();
    await adapter.disconnect();
  });
});

describe('OAuth Callback Flow — the app a sign-in was started at', () => {
  async function seedPendingFor(scope: any, resource: string | undefined): Promise<string> {
    const store = scope.auth.authorizationStore;
    const pending = store.createPendingRecord({
      clientId: 'local-client',
      redirectUri: 'http://127.0.0.1:54321/callback',
      scopes: ['openid'],
      pkce: generatePkceChallenge('a'.repeat(64)),
      state: 'xyz',
      resource,
    });
    await store.storePendingAuthorization(bindSignin(pending, pending.id));
    return pending.id;
  }

  async function submit(scope: any, pendingAuthId: string) {
    const input = createMockHttpRequest({
      headers: { cookie: signinCookie(pendingAuthId), host: 'gateway.example.com' },
      method: 'GET',
      path: '/payroll/oauth/callback',
      query: { pending_auth_id: pendingAuthId, email: 'ada@example.com' },
    });
    const flow = new OauthCallbackFlow(createCallbackMetadata(), input as any, scope, jest.fn(), new Map());
    return runFlowStages(flow, ['parseInput', 'validatePendingAuth']);
  }

  function payrollScope() {
    const scope = createMockScopeEntry({ auth: { mode: 'local' } as any });
    Object.assign(scope, { routeBase: '/payroll', fullPath: '/payroll' });
    return scope;
  }

  it("refuses a sign-in started at another app's authorize endpoint", async () => {
    const scope = payrollScope();
    const pendingAuthId = await seedPendingFor(scope, 'https://gateway.example.com/desk');

    const { output, state } = await submit(scope, pendingAuthId);

    expect(output?.status).toBe(400);
    expect(String(output?.body)).toContain('another app');
    expect(state.userSub).toBeUndefined();
  });

  it("goes on with a sign-in started at this app's authorize endpoint, on any host", async () => {
    const scope = payrollScope();
    const pendingAuthId = await seedPendingFor(scope, 'http://127.0.0.1:3000/payroll/');

    const { output, state } = await submit(scope, pendingAuthId);

    expect(output).toBeUndefined();
    expect(state.userSub).toBeDefined();
  });

  it('goes on with a sign-in stored before records named their resource', async () => {
    const scope = payrollScope();
    const pendingAuthId = await seedPendingFor(scope, undefined);

    const { output } = await submit(scope, pendingAuthId);

    expect(output).toBeUndefined();
  });
});
