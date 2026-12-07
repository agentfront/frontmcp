/**
 * `this.authProviders` reports each credential a factory, the source or a refresh gives the caller, and each that fails
 * (#1672): to the `onUse` listener, naming the provider and the caller, never the credential.
 */
import { MemoryStorageAdapter } from '@frontmcp/utils';

import type { AuthorizationVault } from '../../session';
import { AuthProvidersAccessorImpl } from '../auth-providers.accessor.impl';
import { AuthProvidersRegistry } from '../auth-providers.registry';
import type { CredentialSource, CredentialUseEvent } from '../auth-providers.types';
import { AuthProvidersVault } from '../auth-providers.vault';
import { CredentialCache } from '../credential-cache';
import { LazyCredentialLoader } from '../credential-loaders/lazy-loader';

const FACTORY_TOKEN = 'crm-placeholder-factory-token';
const REFRESHED_TOKEN = 'crm-placeholder-refreshed-token';
const SOURCE_KEY = 'ledger-placeholder-source-key';
const CALLER = { user: { sub: 'alice', issuer: 'https://idp.example.com' }, sessionId: 'alice-session' };

async function setUp(source?: CredentialSource) {
  const storage = new MemoryStorageAdapter({ enableSweeper: false });
  await storage.connect();
  const registry = new AuthProvidersRegistry({
    providers: [
      {
        name: 'crm',
        scope: 'user',
        loading: 'lazy',
        factory: async () => ({ type: 'bearer', token: FACTORY_TOKEN }),
        refresh: async () => ({ type: 'bearer', token: REFRESHED_TOKEN }),
      },
      { name: 'ledger', scope: 'user', loading: 'lazy', factory: async () => null },
      {
        name: 'broken',
        scope: 'user',
        loading: 'lazy',
        factory: async () => {
          throw new Error(`upstream refused ${FACTORY_TOKEN}`);
        },
        refresh: async () => {
          throw new Error(`upstream refused ${FACTORY_TOKEN}`);
        },
      },
    ],
  });
  const uses: CredentialUseEvent[] = [];
  const accessor = new AuthProvidersAccessorImpl(
    registry,
    new AuthProvidersVault(storage, { pepper: 'use-events-spec' }),
    new CredentialCache(),
    new LazyCredentialLoader(),
    { sessionId: 'alice-session', userSub: 'alice', vault: {} as AuthorizationVault },
    undefined,
    CALLER,
    source,
    undefined,
    (use) => void uses.push(use),
  );
  return { accessor, uses };
}

const summaryOf = (uses: CredentialUseEvent[]) =>
  uses.map(({ type, providers, reason }) => ({ type, providers, ...(reason !== undefined && { reason }) }));

describe('use events', () => {
  it('report a credential the factory acquired once, not the reads of it the vault and the cache answer', async () => {
    const { accessor, uses } = await setUp();

    await accessor.get('crm');
    await accessor.get('crm');
    await accessor.headers('crm');

    expect(summaryOf(uses)).toEqual([{ type: 'acquired', providers: ['crm'] }]);
    expect(uses[0].caller).toEqual(CALLER);
    expect(typeof uses[0].at).toBe('number');
  });

  it('report a refresh', async () => {
    const { accessor, uses } = await setUp();
    await accessor.get('crm');

    await accessor.refresh('crm');

    expect(summaryOf(uses)).toEqual([
      { type: 'acquired', providers: ['crm'] },
      { type: 'refreshed', providers: ['crm'] },
    ]);
  });

  it('report a credential the source gave as a source hit', async () => {
    const { accessor, uses } = await setUp({
      get: async ({ provider }) => (provider === 'ledger' ? { type: 'bearer', token: SOURCE_KEY } : null),
    });

    await accessor.get('ledger');

    expect(summaryOf(uses)).toEqual([{ type: 'source-hit', providers: ['ledger'] }]);
  });

  it('report a factory and a source that throw, with the stage and the error ID', async () => {
    const { accessor, uses } = await setUp({
      get: async ({ provider }) => {
        if (provider === 'ledger') throw new Error(`source refused ${SOURCE_KEY}`);
        return null;
      },
    });

    const factoryFailure = await accessor.get('broken').catch((error: { errorId: string }) => error);
    const sourceFailure = await accessor.get('ledger').catch((error: { errorId: string }) => error);

    expect(summaryOf(uses)).toEqual([
      { type: 'factory-error', providers: ['broken'], reason: 'factory' },
      { type: 'factory-error', providers: ['ledger'], reason: 'source' },
    ]);
    expect(uses[0].errorId).toBe((factoryFailure as { errorId: string }).errorId);
    expect(uses[1].errorId).toBe((sourceFailure as { errorId: string }).errorId);
  });

  it('report a refresh that throws, which answers null', async () => {
    const { accessor, uses } = await setUp();
    await accessor.set('broken', { type: 'bearer', token: FACTORY_TOKEN });

    expect(await accessor.refresh('broken')).toBeNull();

    expect(summaryOf(uses)).toEqual([{ type: 'factory-error', providers: ['broken'], reason: 'refresh' }]);
  });

  it('never carry a credential value', async () => {
    const { accessor, uses } = await setUp({
      get: async ({ provider }) => (provider === 'ledger' ? { type: 'bearer', token: SOURCE_KEY } : null),
    });

    await accessor.get('crm');
    await accessor.refresh('crm');
    await accessor.get('ledger');
    await accessor.get('broken').catch(() => undefined);

    const reported = JSON.stringify(uses);
    for (const value of [FACTORY_TOKEN, REFRESHED_TOKEN, SOURCE_KEY]) expect(reported).not.toContain(value);
  });
});
