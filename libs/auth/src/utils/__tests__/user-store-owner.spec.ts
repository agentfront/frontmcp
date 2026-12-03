/**
 * Per-user stores keep a user qualified by issuer or tenant under keys of their own (`q:` after the store's prefix or
 * namespace), so a record stored under a bare subject of any form stays its owner's, and no bare subject changes key.
 */
import { MemoryStorageAdapter, sha256Hex } from '@frontmcp/utils';

import type { Credential } from '../../session';
import {
  resumeOwnerOf,
  signCredentialResumeToken,
  verifyCredentialResumeToken,
} from '../../session/credential-resume-link';
import { CredentialsAccessorImpl } from '../../session/credentials-accessor.impl';
import { SecureStoreAccessorImpl } from '../../session/secure-store-accessor.impl';
import { EncryptedStorageSecureStoreBackend } from '../../session/secure-store-backends';
import { SessionCredentialVault } from '../../session/session-credential-vault';
import { AuthProvidersVault } from '../../vault/auth-providers.vault';
import { isSameOwner, qualifiedUser, subjectOfOwner, userStoreKeyPart, type UserStoreOwner } from '../user-store-owner';

const PEPPER = 'test-vault-pepper-fixed-32-bytes-min';
/** A subject from before qualified keys, shaped like one. */
const LEGACY_SUBJECTS = ['aQ.dA:alice', '~aQ.dA:alice'];

async function memoryStorage(): Promise<MemoryStorageAdapter> {
  const storage = new MemoryStorageAdapter({ enableSweeper: false });
  await storage.connect();
  return storage;
}

describe('userStoreKeyPart', () => {
  it('keeps a bare subject as it is, and puts a qualified user in the q: family', () => {
    expect(userStoreKeyPart('alice', 'idx:')).toBe('idx:alice');
    expect(userStoreKeyPart(qualifiedUser('alice', 'aQ.dA:alice'), 'idx:')).toBe('q:idx:aQ.dA:alice');
    expect(userStoreKeyPart(qualifiedUser('alice', 'k'), 'user:', (id) => `#${id}`)).toBe('q:user:#k');
  });

  it('tells owners apart by kind and key, and gives the subject of either', () => {
    expect(isSameOwner('alice', 'alice')).toBe(true);
    expect(isSameOwner(qualifiedUser('alice', 'k'), qualifiedUser('bob', 'k'))).toBe(true);
    expect(isSameOwner('k', qualifiedUser('alice', 'k'))).toBe(false);
    expect(isSameOwner(qualifiedUser('alice', 'k'), 'k')).toBe(false);
    expect(subjectOfOwner(qualifiedUser('alice', 'k'))).toBe('alice');
    expect(subjectOfOwner('bob')).toBe('bob');
  });
});

describe.each(LEGACY_SUBJECTS)('a record stored under the bare subject %s', (legacySubject) => {
  const tenantCaller: UserStoreOwner = qualifiedUser('alice', legacySubject);

  it('stays its owner’s in this.credentials, and no qualified user with that key reads it', async () => {
    const storage = await memoryStorage();
    const vault = new SessionCredentialVault({ storage, pepper: PEPPER });
    const vaultId = await vault.rotateVault(legacySubject);
    await vault.store(legacySubject, vaultId, 'github', { secret: 'legacy-secret' });
    const accessorFor = (owner: UserStoreOwner) =>
      new CredentialsAccessorImpl({ vault, resolveSub: () => owner, signingSecret: 's', basePath: 'https://h/mcp' });

    await expect(accessorFor(legacySubject).get('github')).resolves.toEqual({ secret: 'legacy-secret' });
    await expect(accessorFor(tenantCaller).get('github')).resolves.toBeUndefined();
    await expect(accessorFor(tenantCaller).list()).resolves.toEqual([]);
  });

  it('stays its owner’s in the secure store, and no qualified user with that key reads it', async () => {
    const backend = new EncryptedStorageSecureStoreBackend({ storage: await memoryStorage(), pepper: PEPPER });
    const accessorFor = (owner: UserStoreOwner) =>
      new SecureStoreAccessorImpl({ backend, resolveSub: () => owner, resolveSessionId: () => undefined });
    await accessorFor(legacySubject).set('token', 'legacy-secret');

    await expect(accessorFor(legacySubject).get('token')).resolves.toBe('legacy-secret');
    await expect(accessorFor(tenantCaller).get('token')).resolves.toBeUndefined();
  });

  it('stays its owner’s in the authProviders vault, and no qualified user with that key reads it', async () => {
    const vault = new AuthProvidersVault(await memoryStorage(), { pepper: PEPPER });
    const credential = { type: 'bearer', token: 'legacy-token' } as Credential;
    await vault.storeCredential('s1', 'github', credential, 'user', legacySubject);

    await expect(vault.getCredential('s1', 'github', 'user', legacySubject)).resolves.toEqual(credential);
    await expect(vault.getCredential('s1', 'github', 'user', tenantCaller)).resolves.toBeNull();
  });
});

describe('bare subjects keep their keys', () => {
  it('in this.credentials, the secure store and the authProviders vault', async () => {
    const storage = await memoryStorage();
    const vault = new SessionCredentialVault({ storage, pepper: PEPPER });
    await vault.store('alice', await vault.rotateVault('alice'), 'github', { secret: 's' });
    const backend = new EncryptedStorageSecureStoreBackend({ storage, pepper: PEPPER });
    await new SecureStoreAccessorImpl({ backend, resolveSub: () => 'alice', resolveSessionId: () => undefined }).set(
      'token',
      's',
    );
    await new AuthProvidersVault(storage, { pepper: PEPPER }).storeCredential(
      's1',
      'github',
      { type: 'bearer', token: 't' } as Credential,
      'user',
      'alice',
    );

    const keys = await storage.keys('*');
    expect(keys).toEqual(
      expect.arrayContaining([
        'mcp:cred:idx:alice',
        expect.stringMatching(/^mcp:cred:data:alice:/),
        `mcp:secret:data:u:${sha256Hex('alice').slice(0, 32)}:token`,
        `authproviders:user:${sha256Hex('alice')}:github`,
      ]),
    );
    expect(keys.some((key) => key.includes('q:'))).toBe(false);
  });
});

describe('resume tokens of a qualified user', () => {
  it('carry the subject and the qualified key, and give back the same owner', () => {
    const owner = qualifiedUser('alice', 'aQ.dA:alice');
    const payload = verifyCredentialResumeToken(signCredentialResumeToken({ sub: owner, key: 'github' }, 's'), 's');

    expect(payload).toMatchObject({ sub: 'alice', qualified: 'aQ.dA:alice' });
    expect(resumeOwnerOf(payload!)).toEqual(owner);
    expect(resumeOwnerOf({ sub: 'alice', key: 'github', exp: 1 })).toBe('alice');
  });
});
