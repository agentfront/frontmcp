/** A credential load that ends while the caller's credential is set or revoked never puts its own in the vault. */
import { MemoryStorageAdapter, type StorageAdapter } from '@frontmcp/utils';

import type { AuthorizationVault } from '../../session';
import { AuthProvidersAccessorImpl } from '../auth-providers.accessor.impl';
import { AuthProvidersRegistry } from '../auth-providers.registry';
import { AuthProvidersVault } from '../auth-providers.vault';
import { CredentialCache } from '../credential-cache';
import { LazyCredentialLoader } from '../credential-loaders/lazy-loader';

const SESSION = 'principal:alice';
const caller = { user: { sub: 'alice' }, sessionId: SESSION };
const bearer = (token: string) => ({ type: 'bearer' as const, token });

/** The store, running `change` right after the load looked for changes the last time before it stores. */
function changingBeforeTheWrite(storage: MemoryStorageAdapter, change: () => Promise<unknown>): StorageAdapter {
  let looks = 0;
  return new Proxy(storage, {
    get: (target, property, receiver) => {
      if (property !== 'get') return Reflect.get(target, property, receiver);
      return async (key: string) => {
        const value = await target.get(key);
        if (key.endsWith('#changed') && ++looks === 2) await change();
        return value;
      };
    },
  }) as StorageAdapter;
}

async function loadDuring(change: (vault: AuthProvidersVault) => Promise<unknown>, forceRefresh = false) {
  const storage = new MemoryStorageAdapter({ enableSweeper: false });
  await storage.connect();
  const other = new AuthProvidersVault(storage, { pepper: 'load-race-spec' });
  if (forceRefresh) await other.storeCredential(SESSION, 'crm', bearer('earlier'), 'user', 'alice');
  const store = changingBeforeTheWrite(storage, () => change(other));
  const accessor = new AuthProvidersAccessorImpl(
    new AuthProvidersRegistry({
      providers: [{ name: 'crm', scope: 'user', loading: 'lazy', factory: async () => bearer('loaded') }],
    }),
    new AuthProvidersVault(store, { pepper: 'load-race-spec' }),
    new CredentialCache(),
    new LazyCredentialLoader(),
    { sessionId: SESSION, userSub: 'alice', vault: {} as AuthorizationVault },
  );
  const answered = (await accessor.get('crm', { forceRefresh }))?.credential ?? null;
  return { answered, kept: await other.getCredential(SESSION, 'crm', 'user', 'alice') };
}

const setAnother = (vault: AuthProvidersVault) =>
  vault.replaceCredential(SESSION, 'crm', bearer('set'), 'user', 'alice', { type: 'set', caller });
const revoke = (vault: AuthProvidersVault) => vault.revokeCredential(SESSION, 'crm', 'user', 'alice', caller);

describe('a credential load that ends during a change', () => {
  it.each([false, true])('answers and keeps the credential that was set (forceRefresh: %s)', async (forceRefresh) => {
    expect(await loadDuring(setAnother, forceRefresh)).toEqual({ answered: bearer('set'), kept: bearer('set') });
  });

  it('keeps nothing after a revoke', async () => {
    expect(await loadDuring(revoke)).toEqual({ answered: null, kept: null });
  });

  it('keeps the loaded credential when nothing changed, in place of the one a forced load replaces', async () => {
    const nothing = async () => undefined;

    expect(await loadDuring(nothing)).toEqual({ answered: bearer('loaded'), kept: bearer('loaded') });
    expect(await loadDuring(nothing, true)).toEqual({ answered: bearer('loaded'), kept: bearer('loaded') });
  });
});
