import 'reflect-metadata';

import { createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify } from 'jose';

import { InMemoryAuthorizationStore, InMemoryFederatedAuthSessionStore, JwksService } from '@frontmcp/auth';

import { LocalPrimaryAuth } from '../instance.local-primary-auth';

interface LazyState {
  tokenKeysImpl?: unknown;
  authorizationStoreImpl?: unknown;
  federatedSessionStoreImpl?: unknown;
  orchestratedTokenStoreImpl?: unknown;
  consentStoreImpl?: unknown;
  clientApprovalStoreImpl?: unknown;
  dcrClientRegistryImpl?: unknown;
}

async function makeAuth(options: Record<string, unknown>) {
  const logger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    verbose: jest.fn(),
    child: jest.fn().mockReturnThis(),
  };
  const activeScope = { logger, metadata: { http: { port: 3001 } }, registryFlows: jest.fn() };
  const injectProvider = jest.fn();
  const disposers: Array<() => Promise<void> | void> = [];
  const auth = new LocalPrimaryAuth(
    { fullPath: '', metadata: {}, onDispose: (dispose: () => Promise<void>) => disposers.push(dispose) } as never,
    { getActiveScope: () => activeScope, injectProvider, addDynamicProviders: jest.fn() } as never,
    options as never,
  );
  await auth.ready;
  const jwksService = injectProvider.mock.calls
    .map(([provider]) => provider as { provide: unknown; value: unknown })
    .find((provider) => provider.provide === JwksService)?.value as JwksService;
  const dispose = () => Promise.all(disposers.map((run) => run()));
  return { auth, state: auth as unknown as LazyState, jwksService, dispose };
}

const BUILT_LAZILY = [
  'tokenKeysImpl',
  'authorizationStoreImpl',
  'federatedSessionStoreImpl',
  'orchestratedTokenStoreImpl',
  'consentStoreImpl',
  'clientApprovalStoreImpl',
  'dcrClientRegistryImpl',
] as const;

describe('LocalPrimaryAuth in public mode (#948)', () => {
  it('builds its keys, OAuth stores and DCR registry only when an OAuth request needs them', async () => {
    const { state, jwksService, dispose } = await makeAuth({ mode: 'public' });

    for (const field of BUILT_LAZILY) expect(state[field]).toBeUndefined();
    await expect(jwksService.getPublicJwks()).resolves.toEqual({ keys: [] });
    await dispose();
  });

  it('signs and verifies its anonymous tokens with the keys it builds on first use', async () => {
    const { auth, state, dispose } = await makeAuth({ mode: 'public' });

    const token = await auth.signAnonymousJwt();

    expect(state.tokenKeysImpl).toBeDefined();
    await expect(auth.verifyGatewayToken(token, 'http://localhost:3001')).resolves.toMatchObject({ ok: true });
    await dispose();
  });

  it('keeps one instance of each store it builds, and stops their timers when the scope is disposed', async () => {
    const { auth, dispose } = await makeAuth({ mode: 'public' });

    const store = auth.authorizationStore;
    const federated = auth.federatedSessionStore as InMemoryFederatedAuthSessionStore;
    const stopTimers = jest.spyOn(federated, 'dispose');

    expect(store).toBeInstanceOf(InMemoryAuthorizationStore);
    expect(auth.authorizationStore).toBe(store);
    expect(auth.dcrClientRegistry).toBe(auth.dcrClientRegistry);
    await dispose();
    expect(stopTimers).toHaveBeenCalledTimes(1);
  });

  it('checks a configured signKey at startup and publishes its public key', async () => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const { auth, state, jwksService, dispose } = await makeAuth({
      mode: 'public',
      signKey: { ...(await exportJWK(privateKey)), kid: 'k1' },
    });

    expect(state.tokenKeysImpl).toBeDefined();
    const published = await jwksService.getPublicJwks();
    expect(published.keys.map((key) => key.kid)).toEqual(['k1']);
    await expect(jwtVerify(await auth.signAnonymousJwt(), createLocalJWKSet(published))).resolves.toBeDefined();
    await dispose();
  });

  it('builds everything at startup in local mode', async () => {
    const { state, dispose } = await makeAuth({ mode: 'local' });

    for (const field of BUILT_LAZILY) expect(state[field]).toBeDefined();
    await dispose();
  });
});
