/**
 * AuthProvidersVault key ring: rotate the vault secret without losing stored credentials, and report records that no
 * longer decrypt (#1670).
 */

import {
  base64urlEncode,
  encryptAesGcm,
  EncryptedTypedStorage,
  hkdfSha256,
  MemoryStorageAdapter,
  randomBytes,
  StorageNotSupportedError,
} from '@frontmcp/utils';

import type { AuthLogger } from '../../common/auth-logger.interface';
import type { AppCredential, Credential } from '../../session';
import { AuthProvidersRegistry } from '../auth-providers.registry';
import { authProvidersVaultOptionsSchema } from '../auth-providers.types';
import { AuthProvidersVault } from '../auth-providers.vault';
import { CredentialKeyRing, LEGACY_CREDENTIAL_KID } from '../credential-key-ring';
import { createUpstreamRevoker } from '../credential-upstream-revoke';

const OLD_SECRET = 'old-vault-secret-0123456789';
const NEW_SECRET = 'new-vault-secret-9876543210';
const TOKEN = 'token-kept-in-the-vault';

function mockLogger(): jest.Mocked<AuthLogger> {
  return { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
}

async function memoryStorage(): Promise<MemoryStorageAdapter> {
  const storage = new MemoryStorageAdapter({ enableSweeper: false });
  await storage.connect();
  return storage;
}

function bearer(token = TOKEN): Credential {
  return { type: 'bearer', token } as Credential;
}

async function credentialKey(storage: MemoryStorageAdapter): Promise<string> {
  const keys = (await storage.keys('authproviders:*')).filter((key) => !key.includes('#'));
  expect(keys).toHaveLength(1);
  return keys[0];
}

async function storedKid(storage: MemoryStorageAdapter, key: string): Promise<string> {
  return JSON.parse((await storage.get(key)) as string).kid;
}

/** Writes a credential exactly as 1.15.0 and 1.15.1 did: one key derived from the secret, under a constant kid. */
async function writeAsBefore(storage: MemoryStorageAdapter, key: string, secret: string): Promise<void> {
  const legacyKey = hkdfSha256(
    new TextEncoder().encode(secret),
    new Uint8Array(0),
    new TextEncoder().encode('frontmcp-auth-providers-vault-v1'),
    32,
  );
  const appCredential: AppCredential = {
    appId: 'authproviders:',
    providerId: 'jira',
    credential: bearer(),
    acquiredAt: Date.now(),
    isValid: true,
  };
  const iv = randomBytes(12);
  const plaintext = new TextEncoder().encode(JSON.stringify({ storageKey: key, appCredential }));
  const { ciphertext, tag } = encryptAesGcm(legacyKey, plaintext, iv);
  const record = {
    alg: 'A256GCM',
    kid: 'authproviders-v1',
    iv: base64urlEncode(iv),
    tag: base64urlEncode(tag),
    data: base64urlEncode(ciphertext),
  };
  await storage.set(key, JSON.stringify(record), { ttlSeconds: 600 });
}

/** Reads a credential as 1.15.0 and 1.15.1 did. */
async function readAsBefore(storage: MemoryStorageAdapter, key: string, secret: string): Promise<unknown> {
  const legacyKey = hkdfSha256(
    new TextEncoder().encode(secret),
    new Uint8Array(0),
    new TextEncoder().encode('frontmcp-auth-providers-vault-v1'),
    32,
  );
  const legacy = new EncryptedTypedStorage<{ appCredential: AppCredential }>(storage, {
    keys: [{ kid: 'authproviders-v1', key: legacyKey }],
    earlierValues: 'rewrite',
  });
  return (await legacy.get(key))?.appCredential.credential ?? null;
}

/** The key a vault writes alice's jira credential under. */
async function aliceKey(storage: MemoryStorageAdapter): Promise<string> {
  const probe = new AuthProvidersVault(storage, { pepper: 'probe' });
  await probe.storeCredential('s', 'jira', bearer(), 'user', 'alice');
  const key = await credentialKey(storage);
  await storage.delete(key);
  return key;
}

describe('AuthProvidersVault with one secret, as in 1.15.0', () => {
  it('reads a credential 1.15.1 wrote under the constant kid, and leaves it as it is', async () => {
    const storage = await memoryStorage();
    const key = await aliceKey(storage);
    await writeAsBefore(storage, key, OLD_SECRET);
    const before = await storage.get(key);
    const logger = mockLogger();

    const vault = new AuthProvidersVault(storage, { pepper: OLD_SECRET, logger });

    expect(await vault.getCredential('s', 'jira', 'user', 'alice')).toEqual(bearer());
    expect(await storage.get(key)).toBe(before);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('writes under the constant kid, so an instance still on 1.15.1 reads it', async () => {
    const storage = await memoryStorage();
    const vault = new AuthProvidersVault(storage, { pepper: OLD_SECRET });

    await vault.storeCredential('s', 'jira', bearer(), 'user', 'alice');
    const key = await credentialKey(storage);

    expect(await storedKid(storage, key)).toBe(LEGACY_CREDENTIAL_KID);
    expect(await readAsBefore(storage, key, OLD_SECRET)).toEqual(bearer());
  });

  it('answers null for a 1.15.1 credential when the secret changed and no previous secret is listed', async () => {
    const storage = await memoryStorage();
    const key = await aliceKey(storage);
    await writeAsBefore(storage, key, OLD_SECRET);

    const vault = new AuthProvidersVault(storage, { pepper: NEW_SECRET });

    expect(await vault.getCredential('s', 'jira', 'user', 'alice')).toBeNull();
    expect(vault.undecryptableCount).toBe(1);
  });
});

describe('AuthProvidersVault with previous secrets', () => {
  it('reads a 1.15.1 credential written under the previous secret, and encrypts it again under the current one', async () => {
    const storage = await memoryStorage();
    const key = await aliceKey(storage);
    await writeAsBefore(storage, key, OLD_SECRET);
    const logger = mockLogger();

    const rotated = new AuthProvidersVault(storage, { pepper: NEW_SECRET, previousPeppers: [OLD_SECRET], logger });

    expect(await rotated.getCredential('s', 'jira', 'user', 'alice')).toEqual(bearer());
    expect(await storedKid(storage, key)).toMatch(/^ap-[0-9a-f]{16}$/);
    expect(await storage.ttl(key)).toBeGreaterThan(590);
    expect(logger.warn).not.toHaveBeenCalled();

    const newSecretOnly = new AuthProvidersVault(storage, { pepper: NEW_SECRET });
    expect(await newSecretOnly.getCredential('s', 'jira', 'user', 'alice')).toEqual(bearer());
  });

  it('reads what a vault with the previous secret wrote, from getAllCredentials() too', async () => {
    const storage = await memoryStorage();
    await new AuthProvidersVault(storage, { pepper: OLD_SECRET }).storeCredential(
      's',
      'jira',
      bearer(),
      'user',
      'alice',
    );

    const rotated = new AuthProvidersVault(storage, { pepper: NEW_SECRET, previousPeppers: ['other', OLD_SECRET] });
    const all = await rotated.getAllCredentials('s', 'user', 'alice');

    expect(all.map(({ credential }) => credential)).toEqual([bearer()]);
    expect(
      await new AuthProvidersVault(storage, { pepper: NEW_SECRET }).getCredential('s', 'jira', 'user', 'alice'),
    ).toEqual(bearer());
  });

  it('writes under a kid derived from a hash of the key, never the secret', async () => {
    const storage = await memoryStorage();
    const vault = new AuthProvidersVault(storage, { pepper: NEW_SECRET, previousPeppers: [OLD_SECRET] });

    await vault.storeCredential('s', 'jira', bearer(), 'user', 'alice');
    const raw = (await storage.get(await credentialKey(storage))) as string;
    const otherRing = new CredentialKeyRing({ pepper: OLD_SECRET, previousPeppers: [NEW_SECRET] });

    expect(JSON.parse(raw).kid).toMatch(/^ap-[0-9a-f]{16}$/);
    expect(JSON.parse(otherRing.seal({})).kid).not.toBe(JSON.parse(raw).kid);
    expect(raw).not.toContain(NEW_SECRET);
    expect(raw).not.toContain(TOKEN);
  });

  it('lets an instance with one secret read what an instance listing a previous one wrote, during a rollout', async () => {
    const storage = await memoryStorage();
    await new AuthProvidersVault(storage, { pepper: OLD_SECRET, previousPeppers: [NEW_SECRET] }).storeCredential(
      's',
      'jira',
      bearer(),
      'user',
      'alice',
    );

    const notYetDeployed = new AuthProvidersVault(storage, { pepper: OLD_SECRET });

    expect(await notYetDeployed.getCredential('s', 'jira', 'user', 'alice')).toEqual(bearer());
  });

  it('reads the credential when encrypting it again fails', async () => {
    const storage = await memoryStorage();
    const key = await aliceKey(storage);
    await writeAsBefore(storage, key, OLD_SECRET);
    const before = await storage.get(key);
    jest.spyOn(storage, 'setIfEquals').mockRejectedValue(new Error('store unavailable'));

    const rotated = new AuthProvidersVault(storage, { pepper: NEW_SECRET, previousPeppers: [OLD_SECRET] });

    expect(await rotated.getCredential('s', 'jira', 'user', 'alice')).toEqual(bearer());
    expect(await storage.get(key)).toBe(before);
  });

  it('does not overwrite a credential that changed after it was read', async () => {
    const storage = await memoryStorage();
    const key = await aliceKey(storage);
    await writeAsBefore(storage, key, OLD_SECRET);
    const rotated = new AuthProvidersVault(storage, { pepper: NEW_SECRET, previousPeppers: [OLD_SECRET] });
    const getRaw = storage.get.bind(storage);
    jest.spyOn(storage, 'get').mockImplementationOnce(async (readKey) => {
      const raw = await getRaw(readKey);
      await rotated.storeCredential('s', 'jira', bearer('newer-token'), 'user', 'alice');
      return raw;
    });

    expect(await rotated.getCredential('s', 'jira', 'user', 'alice')).toEqual(bearer());
    expect(await rotated.getCredential('s', 'jira', 'user', 'alice')).toEqual(bearer('newer-token'));
  });

  it('leaves it under the earlier key on a store without compare-and-set, and still reads it', async () => {
    const storage = await memoryStorage();
    const key = await aliceKey(storage);
    await writeAsBefore(storage, key, OLD_SECRET);
    const kidBefore = await storedKid(storage, key);
    jest.spyOn(storage, 'setIfEquals').mockRejectedValue(new StorageNotSupportedError('setIfEquals', 'this store'));
    const set = jest.spyOn(storage, 'set');

    const rotated = new AuthProvidersVault(storage, { pepper: NEW_SECRET, previousPeppers: [OLD_SECRET] });

    expect(await rotated.getCredential('s', 'jira', 'user', 'alice')).toEqual(bearer());
    expect(set).not.toHaveBeenCalled();
    expect(await storedKid(storage, key)).toBe(kidBefore);
    expect(await rotated.getCredential('s', 'jira', 'user', 'alice')).toEqual(bearer());
  });

  it('refuses previous secrets without a current one, instead of encrypting with a random key', () => {
    expect(() => new CredentialKeyRing({ previousPeppers: [OLD_SECRET] })).toThrow(
      'VAULT_SECRET_PREVIOUS needs a current secret',
    );
    expect(() => new CredentialKeyRing({ pepper: '', previousPeppers: [OLD_SECRET] })).toThrow(
      'VAULT_SECRET_PREVIOUS needs a current secret',
    );
    expect(() => new CredentialKeyRing({})).not.toThrow();
  });
});

describe('AuthProvidersVault with keys', () => {
  it('encrypts with the first key, under its kid, and decrypts with every one', async () => {
    const storage = await memoryStorage();
    const key = await aliceKey(storage);
    await writeAsBefore(storage, key, OLD_SECRET);

    const vault = new AuthProvidersVault(storage, {
      pepper: 'ignored-when-keys-are-given',
      keys: [{ kid: '2026-12', secret: NEW_SECRET }, { secret: OLD_SECRET }],
    });

    expect(await vault.getCredential('s', 'jira', 'user', 'alice')).toEqual(bearer());
    expect(await storedKid(storage, key)).toBe('2026-12');
    expect(
      await new AuthProvidersVault(storage, { keys: [{ kid: '2026-12', secret: NEW_SECRET }] }).getCredential(
        's',
        'jira',
        'user',
        'alice',
      ),
    ).toEqual(bearer());
  });

  it('reads what the same secret wrote under its derived kid, after the secret gets a kid of its own', async () => {
    const storage = await memoryStorage();
    await new AuthProvidersVault(storage, { pepper: NEW_SECRET, previousPeppers: [OLD_SECRET] }).storeCredential(
      's',
      'jira',
      bearer(),
      'user',
      'alice',
    );

    const vault = new AuthProvidersVault(storage, { keys: [{ kid: 'named', secret: NEW_SECRET }] });

    expect(await vault.getCredential('s', 'jira', 'user', 'alice')).toEqual(bearer());
    expect(vault.undecryptableCount).toBe(0);
  });

  it('accepts keys in authProvidersVault options, and refuses an entry without a secret or with another field', () => {
    expect(authProvidersVaultOptionsSchema.parse({ keys: [{ kid: 'a', secret: 's' }, { secret: 't' }] }).keys).toEqual([
      { kid: 'a', secret: 's' },
      { secret: 't' },
    ]);
    expect(() => authProvidersVaultOptionsSchema.parse({ keys: [{ secret: '' }] })).toThrow();
    expect(() => authProvidersVaultOptionsSchema.parse({ keys: [{ secret: 's', key: 'x' }] })).toThrow();
    expect(() => authProvidersVaultOptionsSchema.parse({ keys: [] })).toThrow();
  });

  it('refuses one kid listed for two different secrets', () => {
    expect(
      () =>
        new CredentialKeyRing({
          keys: [
            { kid: 'k', secret: NEW_SECRET },
            { kid: 'k', secret: OLD_SECRET },
          ],
        }),
    ).toThrow(/kid "k"/);
  });
});

describe('AuthProvidersVault credentials no key decrypts', () => {
  it('logs one warning that names the cause and the setting, however many there are, and counts them', async () => {
    const storage = await memoryStorage();
    const oldVault = new AuthProvidersVault(storage, { pepper: OLD_SECRET });
    for (const user of ['alice', 'bob', 'carol']) await oldVault.storeCredential('s', 'jira', bearer(), 'user', user);
    await oldVault.storeCredential('s', 'github', bearer(), 'user', 'alice');
    const logger = mockLogger();

    const vault = new AuthProvidersVault(storage, { pepper: NEW_SECRET, logger });
    const reads = await Promise.all(
      ['alice', 'bob', 'carol'].map((user) => vault.getCredential('s', 'jira', 'user', user)),
    );
    const all = await vault.getAllCredentials('s', 'user', 'alice');

    expect(reads).toEqual([null, null, null]);
    expect(all).toEqual([]);
    expect(vault.undecryptableCount).toBe(5);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toMatch(/secret has probably changed/);
    expect(logger.warn.mock.calls[0][0]).toMatch(/VAULT_SECRET_PREVIOUS/);
    expect(logger.warn.mock.calls[0][0]).toMatch(/authProvidersVault\.keys/);
  });

  it('never logs a credential, secret or stored value', async () => {
    const storage = await memoryStorage();
    await new AuthProvidersVault(storage, { pepper: OLD_SECRET }).storeCredential(
      's',
      'jira',
      bearer(),
      'user',
      'alice',
    );
    const raw = (await storage.get(await credentialKey(storage))) as string;
    const logger = mockLogger();

    const vault = new AuthProvidersVault(storage, { pepper: NEW_SECRET, logger });
    await vault.getCredential('s', 'jira', 'user', 'alice');
    await new AuthProvidersVault(storage, {
      pepper: 'third',
      previousPeppers: [NEW_SECRET, OLD_SECRET],
      logger,
    }).getCredential('s', 'jira', 'user', 'alice');

    const logged = JSON.stringify(
      [logger.warn, logger.debug, logger.info, logger.error].flatMap((fn) => fn.mock.calls),
    );
    for (const secretValue of [OLD_SECRET, NEW_SECRET, 'third', TOKEN, JSON.parse(raw).data, JSON.parse(raw).tag]) {
      expect(logged).not.toContain(secretValue);
    }
  });

  it('counts nothing for a credential that is not there', async () => {
    const vault = new AuthProvidersVault(await memoryStorage(), { pepper: NEW_SECRET, logger: mockLogger() });

    expect(await vault.getCredential('s', 'jira', 'user', 'alice')).toBeNull();
    expect(vault.undecryptableCount).toBe(0);
  });
});

describe('AuthProvidersVault revoking a credential written under a previous secret', () => {
  it.each([
    ['revoke()', 'revoke'],
    ['revokeAll()', 'revoke-all'],
  ])('revokes it upstream and deletes it in one %s, without encrypting it again first', async (_call, kind) => {
    const storage = await memoryStorage();
    await new AuthProvidersVault(storage, { pepper: OLD_SECRET }).storeCredential(
      's',
      'jira',
      bearer(),
      'user',
      'alice',
    );
    const key = await credentialKey(storage);
    await storage.expire(key, 600);
    const revoked: Credential[] = [];
    const registry = new AuthProvidersRegistry({
      providers: [
        {
          name: 'jira',
          scope: 'user',
          loading: 'lazy',
          factory: async () => null,
          onRevoke: async (credential) => void revoked.push(credential),
        },
      ],
    });
    const rotated = new AuthProvidersVault(storage, {
      pepper: NEW_SECRET,
      previousPeppers: [OLD_SECRET],
      knownProviders: () => ['jira'],
      upstreamRevoker: createUpstreamRevoker(registry),
    });
    const caller = { user: { sub: 'alice' } };

    if (kind === 'revoke') {
      const seen = await rotated.revokeUpstream('s', 'jira', 'user', 'alice', caller);
      await rotated.revokeCredential('s', 'jira', 'user', 'alice', caller, seen);
    } else {
      const seen = await rotated.revokeAllUpstream('s', 'alice', caller);
      expect(await rotated.revokeAllCredentials('s', 'alice', caller, seen)).toEqual(['jira']);
    }

    expect(revoked).toEqual([bearer()]);
    expect(await storage.exists(key)).toBe(false);
  });
});
