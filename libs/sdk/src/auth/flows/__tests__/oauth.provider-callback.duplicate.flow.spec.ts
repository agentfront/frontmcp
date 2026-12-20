/**
 * OAuth Provider Callback — two callbacks for one provider of one federated sign-in.
 *
 * A callback that loaded the session before the other one claimed it must not write the session back,
 * so its own claim fails and the sign-in issues one code.
 */
import 'reflect-metadata';

import { InMemoryFederatedAuthSessionStore, type FederatedAuthSession } from '@frontmcp/auth';
import { z } from '@frontmcp/lazy-zod';

import { createMockHttpRequest, createMockScopeEntry, runFlowStages } from '../../../__test-utils__';
import { HttpHtmlSchema, httpInputSchema, HttpRedirectSchema, type FlowMetadata } from '../../../common';
import { LocalPrimaryAuth } from '../../instances/instance.local-primary-auth';
import OauthProviderCallbackFlow from '../oauth.provider-callback.flow';

function createMeta(): FlowMetadata<'oauth:provider-callback'> {
  return {
    name: 'oauth:provider-callback',
    plan: {
      pre: ['parseInput', 'handleConsentSubmission', 'loadFederatedSession', 'validateProviderCallback'],
      execute: ['exchangeProviderCode', 'storeProviderTokens', 'handleNextProviderOrComplete'],
    },
    inputSchema: httpInputSchema,
    outputSchema: z.union([HttpRedirectSchema, HttpHtmlSchema]),
    access: 'public',
    middleware: { method: 'GET', path: '/oauth/provider/:providerId/callback' },
  } as FlowMetadata<'oauth:provider-callback'>;
}

const session: FederatedAuthSession = {
  id: 'sess-1',
  pendingAuthId: 'pending-1',
  clientId: 'local-client',
  redirectUri: 'http://127.0.0.1:5000/cb',
  scopes: ['openid'],
  userInfo: { email: 'ada@example.com' },
  frontmcpPkce: { challenge: 'x'.repeat(43), method: 'S256' },
  providerQueue: [],
  completedProviders: new Map(),
  skippedProviders: [],
  currentProviderId: 'github',
  currentProviderState: 'federated:sess-1:nonce',
  createdAt: Date.now(),
  expiresAt: Date.now() + 60_000,
};

describe('OauthProviderCallbackFlow — duplicate provider callbacks', () => {
  it('issues one code when a callback that loaded the session before the claim finishes after it', async () => {
    const authOptions = { mode: 'local', providers: [{ id: 'github' }] };
    const scope = createMockScopeEntry({ auth: authOptions as never });
    const createAuthorizationCode = jest.fn(async () => 'minted-code');
    const store = new InMemoryFederatedAuthSessionStore();
    await store.store(session);
    const localAuth = Object.create(LocalPrimaryAuth.prototype) as object;
    Object.defineProperties(localAuth, {
      options: { value: authOptions, configurable: true },
      federatedSessionStore: { value: store, configurable: true },
      providerConfigs: { value: new Map(), configurable: true },
      issuer: { value: 'http://localhost:3001', configurable: true },
      userStoreIssuer: { value: 'http://localhost:3001', configurable: true },
      issuerFor: { value: () => 'http://localhost:3001', configurable: true },
      createAuthorizationCode: { value: createAuthorizationCode, configurable: true },
    });
    (scope as unknown as { auth: unknown }).auth = localAuth;

    const finishCallback = async (loaded: FederatedAuthSession) => {
      const input = createMockHttpRequest({ method: 'GET', path: '/oauth/provider/github/callback' });
      const flow = new OauthProviderCallbackFlow(createMeta(), input as never, scope, jest.fn(), new Map());
      (flow as unknown as { state: { set(values: Record<string, unknown>): void } }).state.set({
        federatedSession: loaded,
        providerId: 'github',
        providerTokens: { accessToken: 'gh-token' },
      });
      return (await runFlowStages(flow, ['storeProviderTokens', 'handleNextProviderOrComplete'])).output;
    };
    const first = (await store.get(session.id)) as FederatedAuthSession;
    const late = (await store.get(session.id)) as FederatedAuthSession;

    const firstOutput = await finishCallback(first);
    const lateOutput = await finishCallback(late);

    expect(firstOutput?.kind).toBe('redirect');
    expect(lateOutput?.status).toBe(400);
    expect(String(lateOutput?.body)).toContain('Authentication session expired');
    expect(createAuthorizationCode).toHaveBeenCalledTimes(1);
  });
});
