/**
 * OAuth Connect Flow Tests (Checkpoint 3b)
 *
 * Focused coverage for the mid-session add-credential flow (`/oauth/connect`):
 *   - GET with a valid framework-signed token renders the single-field page
 *   - missing / invalid / tampered tokens are rejected (400)
 *   - POST with a live vault re-invokes authenticate({ resume }) and ADDS the
 *     credential to the existing vault
 *   - POST for a signed subject with no vault yet creates that subject's vault
 *   - a link signed for an anonymous caller is refused (403), and no vault is made
 *
 * Crypto + the resume-link round-trip are exercised against a real
 * SessionCredentialVault + MemoryStorageAdapter.
 */
import 'reflect-metadata';

import { browserSigninCookieValue, SessionCredentialVault, signCredentialResumeToken } from '@frontmcp/auth';
import { MemoryStorageAdapter, signData } from '@frontmcp/utils';

import { createMockHttpRequest, createMockScopeEntry, runFlowStages } from '../../../__test-utils__';
import { HttpHtmlSchema, httpInputSchema, type FlowMetadata } from '../../../common';
import OauthConnectFlow from '../oauth.connect.flow';

const SECRET = 'connect-flow-secret-32-bytes-minimum';
const PEPPER = 'connect-flow-pepper-32-bytes-minimum';

function createConnectMetadata(): FlowMetadata<'oauth:connect'> {
  return {
    name: 'oauth:connect',
    plan: { pre: ['parseInput'], execute: ['handleConnect'] },
    inputSchema: httpInputSchema,
    outputSchema: HttpHtmlSchema,
    access: 'public',
    middleware: { path: '/oauth/connect' },
  } as FlowMetadata<'oauth:connect'>;
}

/**
 * Build a scope whose auth exposes the server `secret`, a live
 * SessionCredentialVault, and an optional `authenticate` verifier + `login`.
 */
async function makeScope(opts: {
  authenticate?: jest.Mock;
  login?: unknown;
  seedSub?: string;
}): Promise<{ scope: any; vault: SessionCredentialVault; adapter: MemoryStorageAdapter }> {
  const adapter = new MemoryStorageAdapter();
  await adapter.connect();
  const vault = new SessionCredentialVault({ storage: adapter, pepper: PEPPER });
  if (opts.seedSub) {
    // Give the subject a LIVE vault (as a prior login would).
    await vault.rotateVault(opts.seedSub);
  }

  const scope = createMockScopeEntry({ auth: { mode: 'local' } as any });
  // Patch the mock auth with the fields the connect flow reads.
  // The single-use keys a link's use and attempts take, as LocalPrimaryAuth.claimOnce keeps them.
  const claims = new Set<string>();
  Object.assign(scope.auth, {
    secret: new TextEncoder().encode(SECRET),
    credentialVault: vault,
    options: { mode: 'local', authenticate: opts.authenticate, login: opts.login },
    claimOnce: async (key: string) => !claims.has(key) && claims.add(key) !== undefined,
    isClaimed: async (key: string) => claims.has(key),
  });
  return { scope, vault, adapter };
}

function token(sub: string, key: string, context?: string): string {
  return signCredentialResumeToken({ sub, key, context }, SECRET);
}

function withSignedSubjectReplaced(signedToken: string, sub: string): string {
  const envelope = JSON.parse(Buffer.from(signedToken, 'base64url').toString('utf8'));
  envelope.data.sub = sub;
  return Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64url');
}

function connectFlow(scope: any, request: Parameters<typeof createMockHttpRequest>[0]): OauthConnectFlow {
  const input = createMockHttpRequest({ path: '/oauth/connect', ...request });
  return new OauthConnectFlow(createConnectMetadata(), input as any, scope, jest.fn(), new Map());
}

async function connect(scope: any, request: Parameters<typeof createMockHttpRequest>[0]) {
  const { output } = await runFlowStages(connectFlow(scope, request), ['parseInput', 'handleConnect']);
  return output;
}

describe('OAuth Connect Flow (Checkpoint 3b)', () => {
  it('rejects a missing token with 400', async () => {
    const { scope, adapter } = await makeScope({});
    const input = createMockHttpRequest({ method: 'GET', path: '/oauth/connect', query: {} });
    const flow = new OauthConnectFlow(createConnectMetadata(), input as any, scope, jest.fn(), new Map());
    const { output } = await runFlowStages(flow, ['parseInput', 'handleConnect']);
    expect(output?.kind).toBe('html');
    expect(output?.status).toBe(400);
    await adapter.disconnect();
  });

  it('rejects an invalid/tampered token with 400', async () => {
    const { scope, adapter } = await makeScope({ seedSub: 'user-1' });
    const input = createMockHttpRequest({
      method: 'GET',
      path: '/oauth/connect',
      query: { token: `${token('user-1', 'acme')}tampered` },
    });
    const flow = new OauthConnectFlow(createConnectMetadata(), input as any, scope, jest.fn(), new Map());
    const { output } = await runFlowStages(flow, ['parseInput', 'handleConnect']);
    expect(output?.kind).toBe('html');
    expect(output?.status).toBe(400);
    await adapter.disconnect();
  });

  it('GET renders the page for a link that names the server', async () => {
    const { scope, adapter } = await makeScope({ seedSub: 'user-1' });
    Object.assign(scope.metadata, { info: { name: 'desk', version: '1.0.0' } });
    const link = signCredentialResumeToken({ sub: 'user-1', key: 'acme', server: 'desk' }, SECRET);

    expect(await connect(scope, { method: 'GET', query: { token: link } })).toMatchObject({
      kind: 'html',
      status: 200,
    });
    await adapter.disconnect();
  });

  it('GET renders the single-field connect page for a valid token', async () => {
    const { scope, adapter } = await makeScope({
      seedSub: 'user-1',
      login: { fields: { apiKey: { type: 'password', label: 'API Key', required: true } } },
    });
    const input = createMockHttpRequest({
      method: 'GET',
      path: '/oauth/connect',
      query: { token: token('user-1', 'acme') },
    });
    const flow = new OauthConnectFlow(createConnectMetadata(), input as any, scope, jest.fn(), new Map());
    const { output } = await runFlowStages(flow, ['parseInput', 'handleConnect']);
    expect(output?.kind).toBe('html');
    const html = String(output?.body);
    expect(html).toContain('name="token"');
    expect(html).toContain('name="apiKey"');
    expect(html).toContain('Connect');
    await adapter.disconnect();
  });

  it.each([
    ['at the root, not under the entry path', { fullPath: '/mcp', routeBase: '' }, '/oauth/connect'],
    [
      'under the path of an app that signs in by itself',
      { fullPath: '/mcp/crm', routeBase: '/crm' },
      '/mcp/crm/oauth/connect',
    ],
  ])('sends its form %s', async (_label, paths, action) => {
    const { scope, adapter } = await makeScope({ seedSub: 'user-1' });
    Object.assign(scope, paths);

    const output = await connect(scope, { method: 'GET', query: { token: token('user-1', 'acme') } });
    expect(String(output?.body)).toContain(`action="${action}"`);
    await adapter.disconnect();
  });

  it('POST with a live vault adds the credential via authenticate({ resume })', async () => {
    const authenticate = jest.fn().mockResolvedValue({ ok: true, credentials: [{ key: 'acme', secret: 'sk-new' }] });
    const { scope, vault, adapter } = await makeScope({ seedSub: 'user-1', authenticate });

    const input = createMockHttpRequest({
      method: 'POST',
      path: '/oauth/connect',
      body: { token: token('user-1', 'acme', 'ctx-1'), apiKey: 'sk-new' },
    });
    const flow = new OauthConnectFlow(createConnectMetadata(), input as any, scope, jest.fn(), new Map());
    const { output } = await runFlowStages(flow, ['parseInput', 'handleConnect']);

    // Verifier received the resume context.
    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(authenticate.mock.calls[0][0]).toEqual({
      fields: { apiKey: 'sk-new' },
      resume: { sub: 'user-1', key: 'acme', context: 'ctx-1' },
    });
    // Success page + credential added to the existing vault.
    expect(output?.kind).toBe('html');
    expect(String(output?.body).toLowerCase()).toContain('connected');
    expect(await vault.get('user-1', 'acme')).toEqual({ secret: 'sk-new' });
    await adapter.disconnect();
  });

  it('POST with a live vault keeps that vault and the credentials already in it', async () => {
    const authenticate = jest.fn().mockResolvedValue({ ok: true, credentials: [{ key: 'acme', secret: 'sk-new' }] });
    const { scope, vault, adapter } = await makeScope({ authenticate });
    const vaultIdBefore = await vault.rotateVault('user-1');
    await vault.store('user-1', vaultIdBefore, 'globex', { secret: 'sk-globex' });

    await connect(scope, { method: 'POST', body: { token: token('user-1', 'acme'), apiKey: 'sk-new' } });

    expect(await vault.getVaultId('user-1')).toBe(vaultIdBefore);
    expect(await vault.get('user-1', 'globex')).toEqual({ secret: 'sk-globex' });
    expect((await vault.list('user-1')).sort()).toEqual(['acme', 'globex']);
    await adapter.disconnect();
  });

  it('POST reports the added credential to callers subscribed to its credential:// resource', async () => {
    const authenticate = jest.fn().mockResolvedValue({ ok: true, credentials: [{ key: 'acme', secret: 'sk-new' }] });
    const { scope, adapter } = await makeScope({ seedSub: 'user-1', authenticate });
    const notifyContentChanged = jest.fn();
    Object.assign(scope, { resources: { notifyContentChanged } });

    const input = createMockHttpRequest({
      method: 'POST',
      path: '/oauth/connect',
      body: { token: token('user-1', 'acme', 'ctx-1'), apiKey: 'sk-new' },
    });
    const flow = new OauthConnectFlow(createConnectMetadata(), input as any, scope, jest.fn(), new Map());
    await runFlowStages(flow, ['parseInput', 'handleConnect']);

    expect(notifyContentChanged).toHaveBeenCalledWith('credential://acme');
    await adapter.disconnect();
  });

  describe('a signed subject with no vault yet', () => {
    it('POST creates the vault for that subject and stores the credential', async () => {
      const authenticate = jest.fn().mockResolvedValue({ ok: true, credentials: [{ key: 'acme', secret: 'sk-new' }] });
      const { scope, vault, adapter } = await makeScope({ authenticate });
      expect(await vault.getVaultId('user-without-vault')).toBeUndefined();

      const output = await connect(scope, {
        method: 'POST',
        body: { token: token('user-without-vault', 'acme'), apiKey: 'sk-new' },
      });

      expect(output?.status).toBe(200);
      expect(String(output?.body).toLowerCase()).toContain('connected');
      expect(await vault.getVaultId('user-without-vault')).toEqual(expect.any(String));
      expect(await vault.get('user-without-vault', 'acme')).toEqual({ secret: 'sk-new' });
      expect(await vault.list('user-without-vault')).toEqual(['acme']);
      await adapter.disconnect();
    });

    it('GET still renders the connect page', async () => {
      const { scope, adapter } = await makeScope({});
      const output = await connect(scope, { method: 'GET', query: { token: token('user-without-vault', 'acme') } });
      expect(output?.status).toBe(200);
      expect(String(output?.body)).toContain('name="token"');
      await adapter.disconnect();
    });

    it('creates a vault for the signed subject only, leaving another subject vault as it was', async () => {
      const authenticate = jest.fn().mockResolvedValue({ ok: true, credentials: [{ key: 'acme', secret: 'sk-new' }] });
      const { scope, vault, adapter } = await makeScope({ authenticate });
      const otherVaultId = await vault.rotateVault('other-user');
      await vault.store('other-user', otherVaultId, 'globex', { secret: 'sk-other' });

      await connect(scope, { method: 'POST', body: { token: token('user-without-vault', 'acme'), apiKey: 'sk-new' } });

      expect(await vault.getVaultId('other-user')).toBe(otherVaultId);
      expect(await vault.list('other-user')).toEqual(['globex']);
      expect(await vault.get('other-user', 'acme')).toBeUndefined();
      expect(await vault.list('user-without-vault')).toEqual(['acme']);
      await adapter.disconnect();
    });

    it('two connects at once write into one vault, so each credential stays readable', async () => {
      const authenticate = jest.fn().mockImplementation(async (input: { resume: { key: string } }) => ({
        ok: true,
        credentials: [{ key: input.resume.key, secret: `${input.resume.key}-secret` }],
      }));
      const { scope, vault, adapter } = await makeScope({ authenticate });

      await Promise.all([
        connect(scope, { method: 'POST', body: { token: token('user-without-vault', 'acme'), apiKey: 'a' } }),
        connect(scope, { method: 'POST', body: { token: token('user-without-vault', 'globex'), apiKey: 'b' } }),
      ]);

      expect(await vault.get('user-without-vault', 'acme')).toEqual({ secret: 'acme-secret' });
      expect(await vault.get('user-without-vault', 'globex')).toEqual({ secret: 'globex-secret' });
      await adapter.disconnect();
    });

    it('creates no vault when every returned credential is malformed', async () => {
      const authenticate = jest.fn().mockResolvedValue({ ok: true, credentials: [{ key: 'acme' }, { secret: 'x' }] });
      const { scope, vault, adapter } = await makeScope({ authenticate });

      const output = await connect(scope, {
        method: 'POST',
        body: { token: token('user-without-vault', 'acme'), apiKey: 'sk-new' },
      });

      expect(output?.status).toBe(400);
      expect(String(output?.body)).toContain('No valid credential was returned');
      expect(await vault.getVaultId('user-without-vault')).toBeUndefined();
      await adapter.disconnect();
    });

    it('creates no vault when authenticate() rejects the submitted value', async () => {
      const authenticate = jest.fn().mockResolvedValue({ ok: false, message: 'Invalid value' });
      const { scope, vault, adapter } = await makeScope({ authenticate });

      const output = await connect(scope, {
        method: 'POST',
        body: { token: token('user-without-vault', 'acme'), apiKey: 'wrong' },
      });

      expect(String(output?.body)).toContain('Invalid value');
      expect(await vault.getVaultId('user-without-vault')).toBeUndefined();
      await adapter.disconnect();
    });
  });

  describe('a link signed for an anonymous caller', () => {
    it.each([
      ['an empty subject', ''],
      ['an anon: placeholder', 'anon:4f1c2b'],
    ])('with %s is refused on GET and POST, asking the caller to sign in', async (_label, anonymousSub) => {
      const authenticate = jest.fn().mockResolvedValue({ ok: true, credentials: [{ key: 'acme', secret: 'sk-new' }] });
      const { scope, vault, adapter } = await makeScope({ authenticate });
      const anonymousToken = token(anonymousSub, 'acme');

      const page = await connect(scope, { method: 'GET', query: { token: anonymousToken } });
      const submit = await connect(scope, { method: 'POST', body: { token: anonymousToken, apiKey: 'sk-new' } });

      for (const output of [page, submit]) {
        expect(output?.kind).toBe('html');
        expect(output?.status).toBe(403);
        expect(String(output?.body)).toContain('login_required');
        expect(String(output?.body)).toContain('Sign in to this server');
        expect(String(output?.body)).not.toContain('name="token"');
      }
      expect(authenticate).not.toHaveBeenCalled();
      expect(await vault.getVaultId(anonymousSub)).toBeUndefined();
      await adapter.disconnect();
    });
  });

  describe('a link whose signed subject was changed', () => {
    it('is refused, and neither subject gets a vault or a credential', async () => {
      const authenticate = jest.fn().mockResolvedValue({ ok: true, credentials: [{ key: 'acme', secret: 'sk-new' }] });
      const { scope, vault, adapter } = await makeScope({ authenticate, seedSub: 'victim-user' });
      const forgedToken = withSignedSubjectReplaced(token('attacker-user', 'acme'), 'victim-user');

      const output = await connect(scope, { method: 'POST', body: { token: forgedToken, apiKey: 'sk-new' } });

      expect(output?.status).toBe(400);
      expect(String(output?.body)).toContain('invalid_token');
      expect(authenticate).not.toHaveBeenCalled();
      expect(await vault.list('victim-user')).toEqual([]);
      expect(await vault.getVaultId('attacker-user')).toBeUndefined();
      await adapter.disconnect();
    });

    it('is refused when an anonymous link is rewritten to name a signed-in subject', async () => {
      const authenticate = jest.fn().mockResolvedValue({ ok: true, credentials: [{ key: 'acme', secret: 'sk-new' }] });
      const { scope, vault, adapter } = await makeScope({ authenticate });
      const forgedToken = withSignedSubjectReplaced(token('', 'acme'), 'user-without-vault');

      const output = await connect(scope, { method: 'POST', body: { token: forgedToken, apiKey: 'sk-new' } });

      expect(output?.status).toBe(400);
      expect(await vault.getVaultId('user-without-vault')).toBeUndefined();
      await adapter.disconnect();
    });
  });

  it('POST re-renders with the error when authenticate() rejects', async () => {
    const authenticate = jest.fn().mockResolvedValue({ ok: false, message: 'Invalid value', retryField: 'apiKey' });
    const { scope, adapter } = await makeScope({
      seedSub: 'user-1',
      authenticate,
      login: { fields: { apiKey: { type: 'password', label: 'API Key' } } },
    });
    const input = createMockHttpRequest({
      method: 'POST',
      path: '/oauth/connect',
      body: { token: token('user-1', 'acme'), apiKey: 'wrong' },
    });
    const flow = new OauthConnectFlow(createConnectMetadata(), input as any, scope, jest.fn(), new Map());
    const { output } = await runFlowStages(flow, ['parseInput', 'handleConnect']);
    expect(output?.kind).toBe('html');
    expect(String(output?.body)).toContain('Invalid value');
    await adapter.disconnect();
  });

  describe('a connect link', () => {
    const accepting = () =>
      jest.fn().mockResolvedValue({ ok: true, credentials: [{ key: 'acme', secret: 'acme-key' }] });

    async function post(scope: any, signed: string, value = 'acme-key') {
      return connect(scope, { method: 'POST', body: { token: signed, acme: value } });
    }

    it('works once: a second submission is refused before authenticate() runs', async () => {
      const authenticate = accepting();
      const { scope, adapter } = await makeScope({ seedSub: 'user-1', authenticate });
      const signed = token('user-1', 'acme');

      const first = await post(scope, signed);
      const second = await post(scope, signed, 'another-key');

      expect({ first: first?.status, second: second?.status }).toEqual({ first: 200, second: 400 });
      expect(String(second?.body)).toContain('already used');
      expect(authenticate).toHaveBeenCalledTimes(1);
      await adapter.disconnect();
    });

    it('takes five values at most, then refuses even a right one', async () => {
      const authenticate = jest.fn().mockResolvedValue({ ok: false, message: 'Invalid value' });
      const { scope, adapter } = await makeScope({ seedSub: 'user-1', authenticate });
      const signed = token('user-1', 'acme');
      for (let attempt = 1; attempt <= 5; attempt++) await post(scope, signed, `wrong-${attempt}`);
      authenticate.mockResolvedValue({ ok: true, credentials: [{ key: 'acme', secret: 'acme-key' }] });

      const sixth = await post(scope, signed);

      expect(sixth?.status).toBe(400);
      expect(String(sixth?.body)).toContain('tried too many times');
      expect(authenticate).toHaveBeenCalledTimes(5);
      await adapter.disconnect();
    });

    it('keeps working after a submission that gave no credential to keep', async () => {
      const authenticate = jest.fn().mockResolvedValueOnce({ ok: true, credentials: [] });
      authenticate.mockResolvedValue({ ok: true, credentials: [{ key: 'acme', secret: 'acme-key' }] });
      const { scope, vault, adapter } = await makeScope({ seedSub: 'user-1', authenticate });
      const signed = token('user-1', 'acme');

      const empty = await post(scope, signed);
      const next = await post(scope, signed);

      expect({ empty: empty?.status, next: next?.status }).toEqual({ empty: 400, next: 200 });
      expect(await vault.get('user-1', 'acme')).toEqual({ secret: 'acme-key' });
      await adapter.disconnect();
    });

    it('keeps nothing when it expires while its value is checked', async () => {
      const signed = signCredentialResumeToken({ sub: 'user-1', key: 'acme', ttlMs: 50 }, SECRET);
      const authenticate = jest.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
        return { ok: true as const, credentials: [{ key: 'acme', secret: 'acme-key' }] };
      });
      const { scope, vault, adapter } = await makeScope({ seedSub: 'user-1', authenticate });

      const answer = await post(scope, signed);

      expect(answer?.status).toBe(400);
      expect(String(answer?.body)).toContain('expired');
      expect(await vault.get('user-1', 'acme')).toBeUndefined();
      await adapter.disconnect();
    });

    it('names on the page the account it was made for', async () => {
      const { scope, adapter } = await makeScope({ seedSub: 'user-1' });
      const signed = signCredentialResumeToken({ sub: 'user-1', key: 'acme', account: 'nour@example.com' }, SECRET);

      const page = await connect(scope, { method: 'GET', query: { token: signed } });

      expect(String(page?.body)).toContain('For nour@example.com');
      await adapter.disconnect();
    });

    it('refuses another payload signed with the same secret', async () => {
      const authenticate = accepting();
      const { scope, adapter } = await makeScope({ seedSub: 'user-1', authenticate });
      const otherPayload = Buffer.from(
        signData({ sub: 'user-1', key: 'acme', exp: Date.now() + 60_000 }, { secret: SECRET }),
        'utf8',
      ).toString('base64url');

      const answer = await post(scope, otherPayload);

      expect(answer?.status).toBe(400);
      expect(authenticate).not.toHaveBeenCalled();
      await adapter.disconnect();
    });
  });

  describe('bound to the signed-in browser (#1694)', () => {
    async function boundScope(authenticate = jest.fn()) {
      const made = await makeScope({ seedSub: 'user-1', authenticate });
      Object.assign(made.scope.auth, { requiresSignedInBrowser: true, signingSecret: SECRET });
      return made;
    }
    const browserOf = (sub: string) => ({ cookie: `frontmcp_browser=${browserSigninCookieValue([], sub, SECRET)}` });

    it.each([
      ['not signed in', {}],
      ['signed in as another user', browserOf('user-2')],
    ])('refuses a browser %s before taking an attempt, and the link stays usable', async (_case, headers) => {
      const authenticate = jest.fn().mockResolvedValue({ ok: true, credentials: [{ key: 'acme', secret: 'k' }] });
      const { scope, vault, adapter } = await boundScope(authenticate);
      const signed = signCredentialResumeToken({ sub: 'user-1', key: 'acme', account: 'nour@example.com' }, SECRET);

      const page = await connect(scope, { method: 'GET', query: { token: signed }, headers });
      for (let attempt = 1; attempt <= 6; attempt++) {
        await connect(scope, { method: 'POST', body: { token: signed, acme: 'k' }, headers });
      }
      const right = await connect(scope, {
        method: 'POST',
        body: { token: signed, acme: 'k' },
        headers: browserOf('user-1'),
      });

      expect(page?.status).toBe(403);
      expect(String(page?.body)).toContain('This connect link is for nour@example.com');
      expect(authenticate).toHaveBeenCalledTimes(1);
      expect(right?.status).toBe(200);
      expect(await vault.get('user-1', 'acme')).toEqual({ secret: 'k' });
      await adapter.disconnect();
    });

    it('opens in the browser its user signed in with', async () => {
      const { scope, adapter } = await boundScope();
      const signed = token('user-1', 'acme');

      const page = await connect(scope, { method: 'GET', query: { token: signed }, headers: browserOf('user-1') });

      expect(page?.status).toBe(200);
      expect(String(page?.body)).toContain('name="token"');
      await adapter.disconnect();
    });
  });
});
