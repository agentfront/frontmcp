/**
 * Renewing a provider token that has expired, for one authorization on several instances that share a store: one of
 * them renews it and the others use what it stored, as a provider may accept each refresh token only once.
 */
import { MemoryStorageAdapter, StorageNotSupportedError } from '@frontmcp/utils';

import { InMemoryOrchestratedTokenStore } from '../../session/orchestrated-token.store';
import { StorageOrchestratedTokenStore } from '../../session/storage-orchestrated-token.store';
import { deriveAuthorizationId } from '../../utils/authorization-id.utils';
import { OrchestratedAuthorization, type TokenRefreshCallback, type TokenStore } from '../orchestrated.authorization';

const TOKEN = 'header.payload.signature';
const AUTHORIZATION_ID = deriveAuthorizationId(TOKEN);

describe('OrchestratedAuthorization renewing a provider token', () => {
  let adapter: MemoryStorageAdapter;
  let spent: string[];

  /** A provider that takes a while to answer and accepts each refresh token once. */
  const rotatingProvider: TokenRefreshCallback = async (_providerId, refreshToken) => {
    const refused = spent.includes(refreshToken);
    spent.push(refreshToken);
    await new Promise((resolve) => setTimeout(resolve, 60));
    if (refused) throw new Error('invalid_grant');
    return { accessToken: `renewed-with-${refreshToken}`, refreshToken: `${refreshToken}+`, expiresIn: 3600 };
  };

  beforeEach(async () => {
    adapter = new MemoryStorageAdapter();
    await adapter.connect();
    spent = [];
  });

  afterEach(async () => {
    await adapter.disconnect();
  });

  function instanceOn(tokenStore: TokenStore, onTokenRefresh = rotatingProvider): OrchestratedAuthorization {
    return OrchestratedAuthorization.create({ token: TOKEN, user: { sub: 'user-1' }, tokenStore, onTokenRefresh });
  }

  async function storeExpired(tokenStore: TokenStore): Promise<void> {
    const expired = { accessToken: 'expired', refreshToken: 'rt', expiresAt: Date.now() - 1000 };
    await tokenStore.storeTokens(AUTHORIZATION_ID, 'github', expired);
  }

  it('renews it on one instance, and the others use what that one stored', async () => {
    const stores = [1, 2, 3].map(() => new StorageOrchestratedTokenStore(adapter));
    await storeExpired(stores[0]);

    const tokens = await Promise.all(stores.map((store) => instanceOn(store).getToken('github')));

    expect(tokens).toEqual(['renewed-with-rt', 'renewed-with-rt', 'renewed-with-rt']);
    expect(spent).toEqual(['rt']);
    expect(await stores[0].getProviderIds(AUTHORIZATION_ID)).toEqual(['github']);
  });

  it('renews it once the lock of an instance that stopped has lapsed', async () => {
    const store = new StorageOrchestratedTokenStore(adapter);
    await storeExpired(store);
    await adapter.set(`otok:${AUTHORIZATION_ID}#renewing:github`, 'stopped-instance', { ttlSeconds: 1 });

    expect(await instanceOn(store).getToken('github')).toBe('renewed-with-rt');
  });

  it('releases the lock when the renewal fails, so the next one tries again', async () => {
    const store = new StorageOrchestratedTokenStore(adapter);
    await storeExpired(store);
    const unavailable = jest.fn().mockRejectedValue(new Error('provider unavailable'));

    await expect(instanceOn(store, unavailable).getToken('github')).rejects.toThrow('provider unavailable');

    expect(await adapter.keys('*#renewing:*')).toEqual([]);
    expect(await instanceOn(store).getToken('github')).toBe('renewed-with-rt');
  });

  it('renews it without a lock on a store that has no atomic operations', async () => {
    const set = adapter.set.bind(adapter);
    jest.spyOn(adapter, 'set').mockImplementation(async (key, value, options) => {
      if (options?.ifNotExists) throw new StorageNotSupportedError('ifNotExists', 'this storage adapter');
      return set(key, value, options);
    });
    const store = new StorageOrchestratedTokenStore(adapter);
    await storeExpired(store);

    expect(await instanceOn(store).getToken('github')).toBe('renewed-with-rt');
  });

  it('uses the token another instance stored while its own renewal was refused', async () => {
    const store = new InMemoryOrchestratedTokenStore();
    await storeExpired(store);
    const renewedElsewhere: TokenRefreshCallback = async () => {
      await store.storeTokens(AUTHORIZATION_ID, 'github', {
        accessToken: 'from-another-instance',
        refreshToken: 'rt+',
      });
      throw new Error('invalid_grant');
    };

    expect(await instanceOn(store, renewedElsewhere).getToken('github')).toBe('from-another-instance');
    store.dispose();
  });
});
