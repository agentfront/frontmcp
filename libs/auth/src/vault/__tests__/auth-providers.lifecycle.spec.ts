import { MemoryStorageAdapter } from '@frontmcp/utils';

import { CredentialStorageError } from '../../errors/auth-internal.errors';
import { credentialUserOwner } from '../../utils/credential-user-owner';
import { issuerSubjectKey, issuerTenantSubjectKey } from '../../utils/issuer-subject-key';
import { qualifiedUser } from '../../utils/user-store-owner';
import type { CredentialChangeEvent, CredentialSource } from '../auth-providers.types';
import { AuthProvidersVault } from '../auth-providers.vault';

const SECRET = 'sk-live-never-in-an-event';
const bearer = (token: string) => ({ type: 'bearer' as const, token });
const alice = { user: { sub: 'alice' }, sessionId: 'alice-session' };

async function vaultWithChanges(
  storage = new MemoryStorageAdapter({ enableSweeper: false }),
  source?: CredentialSource,
): Promise<{ vault: AuthProvidersVault; changes: CredentialChangeEvent[] }> {
  const changes: CredentialChangeEvent[] = [];
  await storage.connect();
  const vault = new AuthProvidersVault(storage, {
    pepper: 'lifecycle-spec',
    source,
    onChange: (event) => void changes.push(event),
  });
  return { vault, changes };
}

describe('AuthProvidersVault lifecycle', () => {
  it('replaces a kept credential and reports set and rotated, naming the provider and never the credential', async () => {
    const { vault, changes } = await vaultWithChanges();

    await vault.replaceCredential('s1', 'crm', bearer('first'), 'user', 'alice', { type: 'set', caller: alice });
    await vault.replaceCredential('s1', 'crm', bearer(SECRET), 'user', 'alice', { type: 'rotated', caller: alice });

    expect(await vault.getCredential('s1', 'crm', 'user', 'alice')).toEqual(bearer(SECRET));
    expect(changes.map(({ type, providers, caller }) => ({ type, providers, caller }))).toEqual([
      { type: 'set', providers: ['crm'], caller: alice },
      { type: 'rotated', providers: ['crm'], caller: alice },
    ]);
    expect(JSON.stringify(changes)).not.toContain(SECRET);
  });

  it('revokes one credential, and revokes all of a caller but the global ones', async () => {
    const { vault, changes } = await vaultWithChanges();
    await vault.storeCredential('s1', 'crm', bearer('crm'), 'user', 'alice');
    await vault.storeCredential('s1', 'jira', bearer('jira'), 'user', 'alice');
    await vault.storeCredential('s1', 'notes', bearer('notes'), 'session');
    await vault.storeCredential('s1', 'billing', bearer('billing'), 'global');
    await vault.storeCredential('s2', 'notes', bearer('other session'), 'session');

    await vault.revokeCredential('s1', 'crm', 'user', 'alice', alice);
    const revoked = await vault.revokeAllCredentials('s1', 'alice', alice);

    expect(revoked.sort()).toEqual(['jira', 'notes']);
    expect({
      jira: await vault.getCredential('s1', 'jira', 'user', 'alice'),
      notes: await vault.getCredential('s1', 'notes', 'session'),
      billing: await vault.getCredential('s1', 'billing', 'global'),
      otherSession: await vault.getCredential('s2', 'notes', 'session'),
    }).toEqual({ jira: null, notes: null, billing: bearer('billing'), otherSession: bearer('other session') });
    expect(changes.map(({ type, providers }) => ({ type, providers: providers.sort() }))).toEqual([
      { type: 'revoked', providers: ['crm'] },
      { type: 'revoked', providers: ['jira', 'notes'] },
    ]);
  });

  it("deletes a user's credentials under the key of their tenant, and keeps the same subject's in another", async () => {
    const { vault, changes } = await vaultWithChanges();
    const acme = { sub: 'alice', issuer: 'https://idp.example.com', tenantId: 'acme' };
    const globex = { ...acme, tenantId: 'globex' };
    await vault.storeCredential('s1', 'crm', bearer('acme'), 'user', credentialUserOwner(acme));
    await vault.storeCredential('s1', 'crm', bearer('globex'), 'user', credentialUserOwner(globex));

    expect(await vault.deleteUser(acme)).toEqual(['crm']);
    expect(await vault.getCredential('s1', 'crm', 'user', credentialUserOwner(acme))).toBeNull();
    expect(await vault.getCredential('s1', 'crm', 'user', credentialUserOwner(globex))).toEqual(bearer('globex'));
    expect(changes).toEqual([
      { type: 'user-deleted', providers: ['crm'], caller: { user: acme }, at: expect.any(Number) },
    ]);
  });
});

describe('AuthProvidersVault deleteUser with the issuer of the sign-in', () => {
  const SIGN_IN = 'https://gateway.example.com';

  it("deletes a user named by subject alone under the sign-in's issuer, and one of another issuer under theirs", async () => {
    const storage = new MemoryStorageAdapter({ enableSweeper: false });
    await storage.connect();
    const vault = new AuthProvidersVault(storage, { pepper: 'lifecycle-spec', userStoreIssuer: SIGN_IN });
    const own = credentialUserOwner({ sub: 'alice', principalIssuer: SIGN_IN });
    const partner = credentialUserOwner({ sub: 'alice', principalIssuer: 'https://partner.example.com' });
    await vault.storeCredential('s1', 'crm', bearer('own'), 'user', own);
    await vault.storeCredential('s1', 'crm', bearer('partner'), 'user', partner);

    expect(await vault.deleteUser({ sub: 'alice' })).toEqual(['crm']);
    expect(await vault.getCredential('s1', 'crm', 'user', own)).toBeNull();
    expect(await vault.getCredential('s1', 'crm', 'user', partner)).toEqual(bearer('partner'));
    expect(await vault.deleteUser({ sub: 'alice', principalIssuer: 'https://partner.example.com' })).toEqual(['crm']);
  });

  it('reads and writes a bare subject as a user of the sign-in', async () => {
    const storage = new MemoryStorageAdapter({ enableSweeper: false });
    await storage.connect();
    const vault = new AuthProvidersVault(storage, { pepper: 'lifecycle-spec', userStoreIssuer: SIGN_IN });
    await vault.storeCredential('s1', 'crm', bearer('own'), 'user', 'alice');

    expect(
      await vault.getCredential('s1', 'crm', 'user', credentialUserOwner({ sub: 'alice', principalIssuer: SIGN_IN })),
    ).toEqual(bearer('own'));
    expect(await storage.keys('authproviders:user:*')).toEqual([]);
  });
});

describe('AuthProvidersVault deleteUser of a user of another issuer', () => {
  const spellings = ['https://partner.example.com', 'https://partner.example.com/'];

  it.each(spellings.flatMap((kept) => spellings.map((given) => [kept, given])))(
    'finds what the vault and a source keep under %s by %s, and reports it once',
    async (kept, given) => {
      const sourceKeeps = new Set([kept]);
      const deleteUser = async ({ principalIssuer = '' }) => void sourceKeeps.delete(principalIssuer);
      const { vault, changes } = await vaultWithChanges(undefined, { get: async () => null, deleteUser });
      const owner = credentialUserOwner({ sub: 'alice', principalIssuer: kept });
      await vault.storeCredential('s1', 'crm', bearer('partner'), 'user', owner);

      expect(await vault.deleteUser({ sub: 'alice', principalIssuer: given })).toEqual(['crm']);

      expect(await vault.getCredential('s1', 'crm', 'user', owner)).toBeNull();
      expect([...sourceKeeps]).toEqual([]);
      expect(changes.map(({ providers, caller }) => ({ providers, caller }))).toEqual([
        { providers: ['crm'], caller: { user: { sub: 'alice', principalIssuer: given } } },
      ]);
    },
  );

  it.each(spellings)(
    'deletes nothing in the vault when a source fails for %s, and can be called again',
    async (failing) => {
      const asked: Array<string | undefined> = [];
      let isDown = true;
      const deleteUser = async ({ principalIssuer }: { principalIssuer?: string }) => {
        if (isDown && principalIssuer === failing) throw new Error('down');
        asked.push(principalIssuer);
      };
      const { vault, changes } = await vaultWithChanges(undefined, { get: async () => null, deleteUser });
      const [given] = spellings;
      const owner = credentialUserOwner({ sub: 'alice', principalIssuer: given });
      await vault.storeCredential('s1', 'crm', bearer('partner'), 'user', owner);

      await expect(vault.deleteUser({ sub: 'alice', principalIssuer: given })).rejects.toThrow('down');
      expect(await vault.getCredential('s1', 'crm', 'user', owner)).toEqual(bearer('partner'));
      expect(changes).toEqual([]);

      isDown = false;
      asked.length = 0;
      expect(await vault.deleteUser({ sub: 'alice', principalIssuer: given })).toEqual(['crm']);
      expect(asked.sort()).toEqual(spellings);
    },
  );

  it.each(['/', 'https://partner.example.com/tenant'])('keeps the user of a nameless issuer for %s', async (given) => {
    const { vault } = await vaultWithChanges();
    const owner = credentialUserOwner({ sub: 'alice', principalIssuer: '' });
    await vault.storeCredential('s1', 'crm', bearer('nameless'), 'user', owner);

    expect(await vault.deleteUser({ sub: 'alice', principalIssuer: given })).toEqual([]);
    expect(await vault.getCredential('s1', 'crm', 'user', owner)).toEqual(bearer('nameless'));
  });
});

describe('credentialUserOwner', () => {
  it('is the subject alone without a tenant, as before auth.tenant', () => {
    expect(credentialUserOwner({ sub: 'alice', issuer: 'https://idp.example.com' })).toBe('alice');
  });

  it("is the issuer, tenant and subject together with a tenant, as the SDK keys a caller's user credentials", () => {
    expect(credentialUserOwner({ sub: 'alice', issuer: 'https://idp.example.com', tenantId: 'acme' })).toEqual(
      qualifiedUser('alice', issuerTenantSubjectKey('https://idp.example.com', 'acme', 'alice')),
    );
  });

  it('is the user qualified by issuer and subject for a token of another issuer', () => {
    expect([
      credentialUserOwner({ sub: 'alice', principalIssuer: 'https://partner.example.com' }),
      credentialUserOwner({ sub: 'alice' }),
    ]).toEqual([qualifiedUser('alice', issuerSubjectKey('https://partner.example.com', 'alice')), 'alice']);
  });

  it("keeps a subject of the server's own issuer apart from a qualified user whose key it equals", async () => {
    const { vault } = await vaultWithChanges();
    const partner = { sub: 'alice', principalIssuer: 'https://partner.example.com' };
    const lookalike = { sub: issuerSubjectKey('https://partner.example.com', 'alice') };
    await vault.storeCredential('s1', 'crm', bearer('partner'), 'user', credentialUserOwner(partner));

    expect(await vault.getCredential('s1', 'crm', 'user', credentialUserOwner(lookalike))).toBeNull();
    expect(await vault.deleteUser(lookalike)).toEqual([]);
    expect(await vault.getCredential('s1', 'crm', 'user', credentialUserOwner(partner))).toEqual(bearer('partner'));
  });
});

describe('how long the vault keeps a credential', () => {
  it('keeps a credential set for the caller until it is revoked, or for the provider’s storedTtl', async () => {
    const storage = new MemoryStorageAdapter({ enableSweeper: false });
    const writes = jest.spyOn(storage, 'set');
    const { vault } = await vaultWithChanges(storage);

    await vault.replaceCredential('s1', 'crm', bearer('kept'), 'user', 'alice', { type: 'set', caller: alice });
    await vault.replaceCredential('s1', 'jira', bearer('kept'), 'user', 'alice', {
      type: 'set',
      caller: alice,
      storedTtl: 5_000,
    });
    await vault.storeCredential('s1', 'notes', bearer('acquired'), 'user', 'alice');

    const ttlOf = (provider: string) =>
      writes.mock.calls.find(([key]) => key.endsWith(`:${provider}`))?.[2]?.ttlSeconds;
    expect({ crm: ttlOf('crm'), jira: ttlOf('jira'), notes: ttlOf('notes') }).toEqual({
      crm: undefined,
      jira: 5,
      notes: 3_600,
    });
  });
});

describe('revoking when the store fails part of the way', () => {
  async function storedVault(failDeleteOf: (key: string) => 'reject' | 'ignore' | undefined) {
    const storage = new MemoryStorageAdapter({ enableSweeper: false });
    const { vault, changes } = await vaultWithChanges(storage);
    await vault.storeCredential('s1', 'crm', bearer('crm'), 'user', 'alice');
    await vault.storeCredential('s1', 'jira', bearer('jira'), 'user', 'alice');
    const remove = storage.delete.bind(storage);
    const deletes = jest.spyOn(storage, 'delete').mockImplementation(async (key) => {
      const failure = failDeleteOf(key);
      if (failure === 'reject') throw new Error('store unavailable');
      return failure === 'ignore' ? false : remove(key);
    });
    return { vault, changes, deletes };
  }

  it('reports what it touched, throws naming what is still kept, and a second call finishes', async () => {
    const { vault, changes, deletes } = await storedVault((key) => (key.endsWith(':jira') ? 'reject' : undefined));

    await expect(vault.revokeAllCredentials('s1', 'alice', alice)).rejects.toThrow(
      new CredentialStorageError('The credentials of "jira" are still kept after the delete; calling again retries it'),
    );
    const afterFailure = {
      crm: await vault.getCredential('s1', 'crm', 'user', 'alice'),
      jira: await vault.getCredential('s1', 'jira', 'user', 'alice'),
      reported: changes.map(({ type, providers }) => ({ type, providers: [...providers].sort() })),
    };
    deletes.mockRestore();

    expect(afterFailure).toEqual({
      crm: null,
      jira: bearer('jira'),
      reported: [{ type: 'revoked', providers: ['crm', 'jira'] }],
    });
    expect(await vault.revokeAllCredentials('s1', 'alice', alice)).toEqual(['jira']);
    expect(await vault.getCredential('s1', 'jira', 'user', 'alice')).toBeNull();
  });

  it('counts a revoke only when the credential is gone when read back', async () => {
    const { vault, changes } = await storedVault((key) => (key.endsWith(':crm') ? 'ignore' : undefined));

    await expect(vault.revokeCredential('s1', 'crm', 'user', 'alice', alice)).rejects.toThrow(CredentialStorageError);
    await expect(vault.deleteUser({ sub: 'alice' })).rejects.toThrow(/"crm" are still kept/);
    expect(await vault.getCredential('s1', 'crm', 'user', 'alice')).toEqual(bearer('crm'));
    expect(changes.map(({ type }) => type)).toEqual(['user-deleted']);
  });
});
