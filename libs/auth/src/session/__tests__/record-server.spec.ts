/** The instances of a server find the records of its sign-ins, which carry its `info.name`. */
import { MemoryStorageAdapter, randomBytes } from '@frontmcp/utils';

import { createFederatedAuthSession } from '../federated-auth.session';
import { StorageAuthorizationStore } from '../storage-authorization.store';
import { StorageFederatedAuthSessionStore } from '../storage-federated-auth.session';

const PKCE = { challenge: 'c'.repeat(43), method: 'S256' as const };
const GRANT = { clientId: 'client-1', redirectUri: 'https://app.example.com/cb', scopes: ['read'], pkce: PKCE };
const REFRESH = { clientId: 'client-1', userSub: 'user-1', scopes: ['read'] };

let adapter: MemoryStorageAdapter;

beforeEach(async () => {
  adapter = new MemoryStorageAdapter();
  await adapter.connect();
});

afterEach(async () => {
  await adapter.disconnect();
});

describe('StorageAuthorizationStore with a serverName', () => {
  const instance = () => new StorageAuthorizationStore(adapter, { serverName: 'desk' });

  it('finds what another instance of the server wrote, as it was written', async () => {
    const store = instance();
    const pending = store.createPendingRecord(GRANT);
    const code = store.createCodeRecord({ ...GRANT, userSub: 'user-1' });
    const refresh = store.createRefreshTokenRecord(REFRESH);
    await store.storePendingAuthorization(pending);
    await store.storeAuthorizationCode(code);
    await store.storeRefreshToken(refresh);

    const other = instance();
    expect(await other.getPendingAuthorization(pending.id)).toEqual(pending);
    expect(await other.getAuthorizationCode(code.code)).toMatchObject({ userSub: 'user-1', used: false });
    expect(await other.getRefreshToken(refresh.token)).toEqual(refresh);
  });

  it('finds a rotated refresh token until its family ends', async () => {
    const store = instance();
    const refresh = store.createRefreshTokenRecord(REFRESH);
    const next = store.createRefreshTokenRecord(REFRESH);
    await store.storeRefreshToken(refresh);
    await store.rotateRefreshToken(refresh.token, next);

    expect(await instance().getRefreshToken(next.token)).toMatchObject({ userSub: 'user-1' });
    await store.revokeReusedRefreshToken(refresh.token);
    expect(await instance().getRefreshToken(next.token)).toBeNull();
  });
});

describe('StorageFederatedAuthSessionStore with a serverName', () => {
  it.each([
    ['readable', undefined],
    ['sealed', randomBytes(32)],
  ])('finds a %s session that another instance of the server started', async (_label, encryptionKey) => {
    const instance = () => new StorageFederatedAuthSessionStore(adapter, { encryptionKey, serverName: 'desk' });
    const started = createFederatedAuthSession({
      ...GRANT,
      pendingAuthId: 'pending-1',
      frontmcpPkce: PKCE,
      userInfo: {},
      providerIds: ['github'],
    });
    await instance().store(started);

    expect(await instance().get(started.id)).toEqual(started);
  });
});
