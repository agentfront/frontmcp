import { MemoryStorageAdapter } from '@frontmcp/utils';

import { issuerSubjectKey, issuerTenantSubjectKey } from '../../utils/issuer-subject-key';
import { qualifiedUser } from '../../utils/user-store-owner';
import type { CredentialChangeEvent } from '../auth-providers.types';
import { AuthProvidersVault, credentialUserOwner } from '../auth-providers.vault';

const SECRET = 'sk-live-never-in-an-event';
const bearer = (token: string) => ({ type: 'bearer' as const, token });
const alice = { user: { sub: 'alice' }, sessionId: 'alice-session' };

async function vaultWithChanges(): Promise<{ vault: AuthProvidersVault; changes: CredentialChangeEvent[] }> {
  const changes: CredentialChangeEvent[] = [];
  const storage = new MemoryStorageAdapter({ enableSweeper: false });
  await storage.connect();
  const vault = new AuthProvidersVault(storage, {
    pepper: 'lifecycle-spec',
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

describe('credentialUserOwner', () => {
  it('is the subject alone without a tenant, as before auth.tenant', () => {
    expect(credentialUserOwner({ sub: 'alice', issuer: 'https://idp.example.com' })).toBe('alice');
  });

  it("is the issuer, tenant and subject together with a tenant, as the SDK keys a caller's user credentials", () => {
    expect(credentialUserOwner({ sub: 'alice', issuer: 'https://idp.example.com', tenantId: 'acme' })).toEqual(
      qualifiedUser('alice', issuerTenantSubjectKey('https://idp.example.com', 'acme', 'alice')),
    );
  });

  it('is the user qualified by issuer and subject for a token of another issuer; an empty issuer is none', () => {
    expect([
      credentialUserOwner({ sub: 'alice', principalIssuer: 'https://partner.example.com' }),
      credentialUserOwner({ sub: 'alice', principalIssuer: '' }),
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
