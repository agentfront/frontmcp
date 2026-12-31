/** What proves a person's sign-in at an upstream provider comes from the record of that one sign-in. */
import { MemoryStorageAdapter } from '@frontmcp/utils';

import { TokenNotAvailableError } from '../../errors/auth-internal.errors';
import { InMemoryOrchestratedTokenStore } from '../../session/orchestrated-token.store';
import { StorageOrchestratedTokenStore } from '../../session/storage-orchestrated-token.store';
import { deriveAuthorizationId } from '../../utils/authorization-id.utils';
import { OrchestratedAuthorization, type TokenRefreshCallback, type TokenStore } from '../orchestrated.authorization';
import { providerSignInProof, withRenewalLocks } from '../provider-sign-in-proof';

const IDP = 'https://idp.example';
const signIn = { authorizationId: 'sign-in-1', providerId: 'idp' };
const now = () => Math.floor(Date.now() / 1000);

function idTokenOf(claims: Record<string, unknown>): string {
  const encoded = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encoded({ alg: 'ES256' })}.${encoded({ iss: IDP, sub: 'ada', exp: now() + 600, ...claims })}.c2ln`;
}

const keptId = idTokenOf({});
const endedId = idTokenOf({ exp: now() - 5 });

function vault(): InMemoryOrchestratedTokenStore {
  return new InMemoryOrchestratedTokenStore({ encryptionKey: new Uint8Array(32).fill(7) });
}

async function keep(store: InMemoryOrchestratedTokenStore, idToken?: string, refreshToken?: string) {
  await store.storeTokens(signIn.authorizationId, signIn.providerId, { accessToken: 'at', refreshToken, idToken });
}

/** A provider that renews a sign-in once per refresh token. */
function provider(answer: { idToken?: string; refreshToken?: string } = {}) {
  return jest.fn<ReturnType<TokenRefreshCallback>, Parameters<TokenRefreshCallback>>(async () => ({
    accessToken: 'at-2',
    expiresIn: 300,
    issuer: IDP,
    ...answer,
  }));
}

describe('what proves a sign-in at the provider', () => {
  it('is the ID token of the sign-in while it lives, and whom it names', async () => {
    const store = vault();
    const idToken = idTokenOf({ tenant: 'acme' });
    await keep(store, idToken, 'rt-1');
    const renew = provider();
    await expect(providerSignInProof(store, signIn, IDP, renew)).resolves.toEqual({
      token: idToken,
      type: 'id_token',
      subject: 'ada',
      tenant: 'acme',
    });
    expect(renew).not.toHaveBeenCalled();
  });

  it('is the renewed ID token once the kept one has ended, and the vault keeps it', async () => {
    const store = vault();
    await keep(store, endedId, 'rt-1');
    const renew = provider({ idToken: keptId, refreshToken: 'rt-2' });
    await expect(providerSignInProof(store, signIn, IDP, renew)).resolves.toMatchObject({ token: keptId });
    expect(renew).toHaveBeenCalledWith('idp', 'rt-1');
    await expect(store.getRefreshToken('sign-in-1', 'idp')).resolves.toBe('rt-2');
    await expect(store.getIdToken('sign-in-1', 'idp')).resolves.toBe(keptId);
  });

  it('is nothing for an issuer that differs by a trailing slash', async () => {
    const store = vault();
    await keep(store, keptId, 'rt-1');
    await expect(providerSignInProof(store, signIn, `${IDP}/`, provider())).resolves.toBeUndefined();
  });

  it('is nothing when the sign-in ends while the provider renews it, and nothing is kept again', async () => {
    const store = vault();
    await keep(store, endedId, 'rt-1');
    const renew: TokenRefreshCallback = async () => {
      await store.deleteTokens(signIn.authorizationId, signIn.providerId);
      return { accessToken: 'at-2', idToken: keptId, refreshToken: 'rt-2', issuer: IDP };
    };
    await expect(providerSignInProof(store, signIn, IDP, renew)).resolves.toBeUndefined();
    await expect(store.hasTokens(signIn.authorizationId, signIn.providerId)).resolves.toBe(false);
  });

  it('is the refresh token for a provider that renews without an ID token', async () => {
    const store = vault();
    await keep(store, endedId, 'rt-1');
    await expect(providerSignInProof(store, signIn, IDP, provider({ refreshToken: 'rt-2' }))).resolves.toEqual({
      token: 'rt-2',
      type: 'refresh_token',
      subject: 'ada',
    });
    await expect(store.getIdToken('sign-in-1', 'idp')).resolves.toBe(endedId);
  });

  it.each([
    ['nothing is kept for the sign-in', undefined, undefined, provider()],
    ['the sign-in kept no ID token', '', 'rt-1', provider()],
    ['the ID token is from another issuer', idTokenOf({ iss: 'https://other.example' }), 'rt-1', provider()],
    ['the ID token names nobody', idTokenOf({ sub: undefined }), 'rt-1', provider()],
    ['the ID token has ended and there is no refresh token', endedId, undefined, provider()],
    ['the ID token has ended and renewals are off', endedId, 'rt-1', undefined],
  ])('is nothing when %s', async (_case, idToken, refreshToken, renew) => {
    const store = vault();
    if (idToken !== undefined) await keep(store, idToken || undefined, refreshToken);
    await expect(providerSignInProof(store, signIn, IDP, renew)).resolves.toBeUndefined();
  });

  it.each([
    ['subject', { sub: 'grace' }],
    ['issuer', { iss: 'https://other.example' }],
    ['tenant', { tenant: 'umbrella' }],
  ])('is nothing when the provider renews with an ID token of another %s, which is not kept', async (_case, claims) => {
    const store = vault();
    await keep(store, endedId, 'rt-1');
    const renew = provider({ idToken: idTokenOf(claims), refreshToken: 'rt-2' });
    await expect(providerSignInProof(store, signIn, IDP, renew)).resolves.toBeUndefined();
    await expect(store.getIdToken('sign-in-1', 'idp')).resolves.toBe(endedId);
    await expect(store.getRefreshToken('sign-in-1', 'idp')).resolves.toBe('rt-1');
  });

  describe('from a provider that takes each refresh token once', () => {
    const token = 'header.payload.signature';
    const signedIn = { authorizationId: deriveAuthorizationId(token), providerId: 'idp' };
    const adapter = new MemoryStorageAdapter();
    let spent: string[];

    const rotating: TokenRefreshCallback = async (_providerId, refreshToken) => {
      const isRefused = spent.includes(refreshToken);
      spent.push(refreshToken);
      await new Promise((resolve) => setTimeout(resolve, 60));
      if (isRefused) throw new Error('invalid_grant');
      return { accessToken: 'at-2', refreshToken: `${refreshToken}+`, idToken: keptId, issuer: IDP, expiresIn: 300 };
    };

    beforeEach(() => adapter.connect());
    afterEach(() => adapter.disconnect());

    const inMemory = () => {
      const store = vault();
      return [store, store];
    };
    const shared = () => [new StorageOrchestratedTokenStore(adapter), new StorageOrchestratedTokenStore(adapter)];

    it.each<[string, () => TokenStore[]]>([
      ['calls of one instance', inMemory],
      ['two instances that share a store', shared],
    ])('is renewed once for %s, also beside a call for the access token', async (_case, storesOf) => {
      spent = [];
      const [one, other] = storesOf();
      const ended = { accessToken: 'at', refreshToken: 'rt-1', idToken: endedId, expiresAt: Date.now() - 1000 };
      await one.storeTokens(signedIn.authorizationId, signedIn.providerId, ended);
      const options = { token, user: { sub: 'ada' }, tokenStore: other, onTokenRefresh: rotating };

      const answers = await Promise.all([
        providerSignInProof(one, signedIn, IDP, rotating),
        providerSignInProof(other, signedIn, IDP, rotating),
        OrchestratedAuthorization.create(options).getToken('idp'),
      ]);

      expect(answers).toEqual([
        expect.objectContaining({ token: keptId, type: 'id_token' }),
        expect.objectContaining({ token: keptId, type: 'id_token' }),
        'at-2',
      ]);
      expect(spent).toEqual(['rt-1']);
      expect(await one.getRefreshToken(signedIn.authorizationId, 'idp')).toBe('rt-1+');
    });
  });

  it('takes the locks on all renewals of a sign-in or none, so nobody waits for the other', async () => {
    const store = vault();
    const order: string[] = [];
    const held = await store.lockRenewal('sign-in-1', 'second');
    const all = withRenewalLocks(store, 'sign-in-1', ['first', 'second'], async () => order.push('all'));
    await new Promise((resolve) => setTimeout(resolve, 60));
    await withRenewalLocks(store, 'sign-in-1', ['first'], async () => order.push('first'));
    await held?.release();
    await all;
    expect(order).toEqual(['first', 'all']);
    expect(await store.lockRenewal('sign-in-1', 'first')).not.toBeNull();
  });

  it('gives back the locks it has when the store fails at a later one', async () => {
    const store = vault();
    const lockRenewal = store.lockRenewal.bind(store);
    jest.spyOn(store, 'lockRenewal').mockImplementation(async (id, provider) => {
      if (provider === 'second') throw new Error('store is away');
      return lockRenewal(id, provider);
    });

    await expect(withRenewalLocks(store, 'sign-in-1', ['first', 'second'], async () => 'done')).rejects.toThrow(
      'store is away',
    );
    expect(await lockRenewal('sign-in-1', 'first')).not.toBeNull();
  });

  it('is nothing when the provider refuses the renewal, and an error when it gives no answer', async () => {
    const store = vault();
    await keep(store, endedId, 'rt-1');
    const failing = (isTemporary: boolean) => async () => {
      throw new TokenNotAvailableError('not renewed', { isTemporary });
    };
    await expect(providerSignInProof(store, signIn, IDP, failing(false))).resolves.toBeUndefined();
    await expect(providerSignInProof(store, signIn, IDP, failing(true))).rejects.toThrow('not renewed');
  });

  it('is what another instance stored while its own renewal was refused', async () => {
    const store = vault();
    await keep(store, endedId, 'rt-1');
    const renew: TokenRefreshCallback = async () => {
      await keep(store, keptId, 'rt-2');
      throw new Error('invalid_grant');
    };
    await expect(providerSignInProof(store, signIn, IDP, renew)).resolves.toMatchObject({ token: keptId });
  });

  it('never keeps an ID token for a sign-in that kept none', async () => {
    const store = vault();
    await keep(store, undefined, 'rt-1');
    await providerSignInProof(store, signIn, IDP, provider({ idToken: keptId }));
    await expect(store.getIdToken('sign-in-1', 'idp')).resolves.toBeNull();
  });
});
