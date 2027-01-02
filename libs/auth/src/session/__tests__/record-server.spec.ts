/**
 * Records of a sign-in name the server that wrote them (its `info.name`), and a store finds the records of its own
 * server.
 */
import { MemoryStorageAdapter, randomBytes } from '@frontmcp/utils';

import { createFederatedAuthSession } from '../federated-auth.session';
import { StorageAuthorizationStore } from '../storage-authorization.store';
import { StorageFederatedAuthSessionStore } from '../storage-federated-auth.session';

const PKCE = { challenge: 'c'.repeat(43), method: 'S256' as const };
const GRANT = { clientId: 'client-1', redirectUri: 'https://app.example.com/cb', scopes: ['read'], pkce: PKCE };

let adapter: MemoryStorageAdapter;

beforeEach(async () => {
  adapter = new MemoryStorageAdapter();
  await adapter.connect();
});

afterEach(async () => {
  await adapter.disconnect();
});

describe('StorageAuthorizationStore with a serverName', () => {
  const storeOf = (serverName?: string) => new StorageAuthorizationStore(adapter, { serverName });

  async function storeGrant(store: StorageAuthorizationStore) {
    const pending = store.createPendingRecord(GRANT);
    const code = store.createCodeRecord({ ...GRANT, userSub: 'user-1' });
    const refresh = store.createRefreshTokenRecord({ clientId: 'client-1', userSub: 'user-1', scopes: ['read'] });
    await store.storePendingAuthorization(pending);
    await store.storeAuthorizationCode(code);
    await store.storeRefreshToken(refresh);
    return { pending, code, refresh };
  }

  it('finds what another instance of the server wrote, as it was written', async () => {
    const { pending, code, refresh } = await storeGrant(storeOf('desk'));
    const otherInstance = storeOf('desk');

    expect(await otherInstance.getPendingAuthorization(pending.id)).toEqual(pending);
    expect(await otherInstance.getAuthorizationCode(code.code)).toMatchObject({ userSub: 'user-1', used: false });
    expect(await otherInstance.getRefreshToken(refresh.token)).toEqual(refresh);
  });

  it('finds the refresh token that replaces another, and ends its family', async () => {
    const store = storeOf('desk');
    const { refresh } = await storeGrant(store);
    const next = store.createRefreshTokenRecord({ clientId: 'client-1', userSub: 'user-1', scopes: ['read'] });
    await store.rotateRefreshToken(refresh.token, next);

    expect(await store.getRefreshToken(next.token)).toMatchObject({ userSub: 'user-1' });

    await store.revokeReusedRefreshToken(refresh.token, 'client-1');
    expect(await store.getRefreshToken(next.token)).toBeNull();
  });

  it('finds every record without a serverName', async () => {
    const { pending, code, refresh } = await storeGrant(storeOf('desk'));
    const store = storeOf();

    expect(await store.getPendingAuthorization(pending.id)).toEqual(pending);
    expect(await store.getAuthorizationCode(code.code)).not.toBeNull();
    expect(await store.getRefreshToken(refresh.token)).toEqual(refresh);
  });
});

describe('StorageFederatedAuthSessionStore with a serverName', () => {
  const session = () =>
    createFederatedAuthSession({
      ...GRANT,
      pendingAuthId: 'pending-1',
      frontmcpPkce: PKCE,
      userInfo: {},
      providerIds: ['github'],
    });

  it.each([
    ['readable', undefined],
    ['sealed', randomBytes(32)],
  ])('finds a %s session of its own server', async (_label, encryptionKey) => {
    const storeOf = (serverName?: string) =>
      new StorageFederatedAuthSessionStore(adapter, { encryptionKey, serverName });
    const started = session();
    await storeOf('desk').store(started);

    expect(await storeOf('desk').get(started.id)).toEqual(started);
  });
});
