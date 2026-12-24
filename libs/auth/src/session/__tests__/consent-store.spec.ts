/**
 * Remembered Consent Store tests — InMemory + Storage variants.
 *
 * Covers get/set/delete, overwrite-on-set, the `consent:{userSub}:{clientId}`
 * key shape, isolation across (user, client) pairs, and (for the adapter-backed
 * variant) the raw-adapter vs NamespacedStorage key branches.
 */

import { createNamespacedStorage, MemoryStorageAdapter } from '@frontmcp/utils';

import { credentialUserOwner } from '../../utils/credential-user-owner';
import {
  consentDestinationOf,
  consentRecordKey,
  consentRecordUser,
  InMemoryConsentStore,
  rememberedConsentUser,
  type ConsentStore,
  type RememberedConsentRecord,
} from '../consent.store';
import { StorageConsentStore } from '../storage-consent.store';

function makeRecord(overrides: Partial<RememberedConsentRecord> = {}): RememberedConsentRecord {
  return {
    userSub: 'user-1',
    clientId: 'client-1',
    selectedToolIds: ['notes:create'],
    seenToolIds: ['notes:create', 'notes:list'],
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('consentRecordKey', () => {
  it('builds a stable consent:{userSub}:{clientId} key', () => {
    expect(consentRecordKey('user-1', 'client-1')).toBe('consent:user-1:client-1');
  });

  it('escapes % and : in the subject only, so a URL client id keeps its key', () => {
    expect(consentRecordKey('a:b%c', 'https://client.example/meta')).toBe(
      'consent:a%3Ab%25c:https://client.example/meta',
    );
  });

  it("names the place the client's code goes to before the client", () => {
    const key = consentRecordKey('user-1', 'client-1', 'https://desk.example:8443');

    expect(key).toBe('consent-to:user-1:https%3A//desk.example%3A8443:client-1');
  });

  it('keeps a client whose ID reads like a destination apart from that destination', () => {
    expect(consentRecordKey('user-1', 'loopback:client-1')).not.toBe(
      consentRecordKey('user-1', 'client-1', 'loopback'),
    );
  });

  it('names a user of another issuer by issuer and subject, in a family no subject alone reaches', () => {
    const partnerUser = credentialUserOwner({ sub: 'user-1', principalIssuer: 'https://partner.example' });

    const key = consentRecordKey(partnerUser, 'client-1');

    expect(key.startsWith('q:consent:')).toBe(true);
    expect(key).not.toBe(consentRecordKey('user-1', 'client-1'));
    expect(key).not.toBe(consentRecordKey(key, 'client-1'));
  });

  it('gives every (user, client) pair its own key, whatever the user, its issuer or the client contain', () => {
    const subjects = ['a', 'a:b', 'q:consent:a', 'a%3Ab', '%', ':'];
    const issuers = ['https://idp.example', 'https://idp.example:8443', 'x'];
    const clients = ['c', 'b:c', 'https://client.example/meta', ':'];
    const users = [
      ...subjects,
      ...subjects.flatMap((sub) => issuers.map((issuer) => credentialUserOwner({ sub, principalIssuer: issuer }))),
    ];
    const pairs = users.flatMap((user) => clients.map((clientId) => ({ user, clientId })));

    const keys = new Set(pairs.map(({ user, clientId }) => consentRecordKey(user, clientId)));

    expect(keys.size).toBe(pairs.length);
  });
});

/**
 * Shared behavioral contract exercised by both store implementations.
 */
function runConsentStoreContract(name: string, makeStore: () => Promise<ConsentStore> | ConsentStore): void {
  describe(name, () => {
    let store: ConsentStore;

    beforeEach(async () => {
      store = await makeStore();
    });

    it('returns null when no record exists', async () => {
      expect(await store.get('nobody', 'client-1')).toBeNull();
    });

    it('stores and retrieves a record', async () => {
      const record = makeRecord();
      await store.set(record);
      const got = await store.get('user-1', 'client-1');
      expect(got).not.toBeNull();
      expect(got?.userSub).toBe('user-1');
      expect(got?.clientId).toBe('client-1');
      expect(got?.selectedToolIds).toEqual(['notes:create']);
      expect(got?.seenToolIds).toEqual(['notes:create', 'notes:list']);
      expect(got?.updatedAt).toBe(1_700_000_000_000);
    });

    it('overwrites an existing record on set', async () => {
      await store.set(makeRecord());
      await store.set(makeRecord({ selectedToolIds: ['notes:list'], seenToolIds: ['notes:list'], updatedAt: 2 }));
      const got = await store.get('user-1', 'client-1');
      expect(got?.selectedToolIds).toEqual(['notes:list']);
      expect(got?.seenToolIds).toEqual(['notes:list']);
      expect(got?.updatedAt).toBe(2);
    });

    it('isolates records per (userSub, clientId)', async () => {
      await store.set(makeRecord({ userSub: 'user-1', clientId: 'client-1', selectedToolIds: ['a'] }));
      await store.set(makeRecord({ userSub: 'user-1', clientId: 'client-2', selectedToolIds: ['b'] }));
      await store.set(makeRecord({ userSub: 'user-2', clientId: 'client-1', selectedToolIds: ['c'] }));

      expect((await store.get('user-1', 'client-1'))?.selectedToolIds).toEqual(['a']);
      expect((await store.get('user-1', 'client-2'))?.selectedToolIds).toEqual(['b']);
      expect((await store.get('user-2', 'client-1'))?.selectedToolIds).toEqual(['c']);
    });

    it('keeps two pairs apart when the subject of one contains a colon', async () => {
      await store.set(makeRecord({ userSub: 'a:b', clientId: 'c', selectedToolIds: ['first'] }));
      await store.set(makeRecord({ userSub: 'a', clientId: 'b:c', selectedToolIds: ['second'] }));

      expect((await store.get('a:b', 'c'))?.selectedToolIds).toEqual(['first']);
      expect((await store.get('a', 'b:c'))?.selectedToolIds).toEqual(['second']);
    });

    it("keeps a record for each place the client's code goes to", async () => {
      const [desk, web] = ['loopback', 'https://web.example'];
      await store.set(makeRecord({ destination: desk, selectedToolIds: ['desk'] }));

      expect(await store.get('user-1', 'client-1', web)).toBeNull();
      expect(await store.get('user-1', 'client-1')).toBeNull();
      await store.set(makeRecord({ destination: web, selectedToolIds: ['web'] }));
      expect((await store.get('user-1', 'client-1', desk))?.selectedToolIds).toEqual(['desk']);
      expect((await store.get('user-1', 'client-1', web))?.selectedToolIds).toEqual(['web']);
      await store.delete('user-1', 'client-1', desk);
      expect(await store.get('user-1', 'client-1', desk)).toBeNull();
      expect(await store.get('user-1', 'client-1', web)).not.toBeNull();
    });

    it('deletes a record', async () => {
      await store.set(makeRecord());
      await store.delete('user-1', 'client-1');
      expect(await store.get('user-1', 'client-1')).toBeNull();
    });

    it('delete of a missing record is a no-op', async () => {
      await expect(store.delete('ghost', 'client-1')).resolves.toBeUndefined();
    });

    it('keeps the record of a user of another issuer apart from the same subject alone', async () => {
      const partnerUser = credentialUserOwner({ sub: 'user-1', principalIssuer: 'https://partner.example' });
      await store.set(makeRecord({ ...consentRecordUser(partnerUser), selectedToolIds: ['partner'] }));

      expect((await store.get(partnerUser, 'client-1'))?.selectedToolIds).toEqual(['partner']);
      expect(await store.get('user-1', 'client-1')).toBeNull();
      await store.set(makeRecord({ selectedToolIds: ['own'] }));
      expect((await store.get('user-1', 'client-1'))?.selectedToolIds).toEqual(['own']);
      expect((await store.get(partnerUser, 'client-1'))?.selectedToolIds).toEqual(['partner']);
    });

    it('finds a record of a user of another issuer only for that issuer', async () => {
      const partnerUser = credentialUserOwner({ sub: 'user-1', principalIssuer: 'https://partner.example' });
      const otherUser = credentialUserOwner({ sub: 'user-1', principalIssuer: 'https://other.example' });
      await store.set(makeRecord(consentRecordUser(partnerUser)));

      expect(await store.get(otherUser, 'client-1')).toBeNull();
      await store.delete(partnerUser, 'client-1');
      expect(await store.get(partnerUser, 'client-1')).toBeNull();
    });
  });
}

runConsentStoreContract('InMemoryConsentStore', () => new InMemoryConsentStore());

runConsentStoreContract('StorageConsentStore (memory adapter)', async () => {
  const adapter = new MemoryStorageAdapter();
  await adapter.connect();
  return new StorageConsentStore(adapter);
});

describe('consentDestinationOf', () => {
  it.each([
    ['http://127.0.0.1:5555/cb', 'loopback'],
    ['http://localhost:61234/callback', 'loopback'],
    ['https://Web.example/cb?x=1', 'https://web.example'],
    ['https://web.example:8443/other', 'https://web.example:8443'],
    ['cursor://anysphere.cursor/callback', 'cursor://anysphere.cursor'],
    ['com.example.app:/callback', 'com.example.app://'],
    ['not a uri', 'not a uri'],
  ])('reads %s as %s', (redirectUri, destination) => {
    expect(consentDestinationOf(redirectUri)).toBe(destination);
  });
});

describe('rememberedConsentUser', () => {
  const OWN = 'https://idp.example';
  const PARTNER = 'https://partner.example';

  it('is the subject alone for a user of the server’s own issuer, or of an issuer no one named', () => {
    expect(rememberedConsentUser({ sub: 'user-1', subjectIssuer: OWN, ownIssuer: OWN })).toBe('user-1');
    expect(rememberedConsentUser({ sub: 'user-1', ownIssuer: OWN })).toBe('user-1');
    expect(rememberedConsentUser({ sub: 'user-1' })).toBe('user-1');
  });

  it('is the subject with its issuer for a user of another issuer, as its user credentials are kept', () => {
    const partnerUser = rememberedConsentUser({ sub: 'user-1', subjectIssuer: PARTNER, ownIssuer: OWN });

    expect(partnerUser).toEqual(credentialUserOwner({ sub: 'user-1', principalIssuer: PARTNER }));
    expect(consentRecordKey(partnerUser, 'client-a')).not.toBe(consentRecordKey('user-1', 'client-a'));
  });

  it('is the subject with its tenant, and with the issuer that is not the own one', () => {
    const inAcme = rememberedConsentUser({ sub: 'user-1', subjectIssuer: OWN, ownIssuer: OWN, tenantId: 'acme' });

    expect(inAcme).toEqual(credentialUserOwner({ sub: 'user-1', tenantId: 'acme' }));
    expect(rememberedConsentUser({ sub: 'user-1', subjectIssuer: PARTNER, tenantId: 'acme' })).toEqual(
      credentialUserOwner({ sub: 'user-1', issuer: PARTNER, tenantId: 'acme' }),
    );
  });

  it('names a user an issuer named with its issuer when the server has no issuer of its own (local mode)', () => {
    expect(rememberedConsentUser({ sub: 'user-1', subjectIssuer: PARTNER })).toEqual(
      credentialUserOwner({ sub: 'user-1', principalIssuer: PARTNER }),
    );
  });
});

describe('InMemoryConsentStore — size/clear helpers', () => {
  it('tracks size and clears', async () => {
    const store = new InMemoryConsentStore();
    expect(store.size).toBe(0);
    await store.set(makeRecord());
    await store.set(makeRecord({ clientId: 'client-2' }));
    expect(store.size).toBe(2);
    store.clear();
    expect(store.size).toBe(0);
  });

  it('returns a defensive copy (mutating the input does not corrupt the store)', async () => {
    const store = new InMemoryConsentStore();
    const record = makeRecord();
    await store.set(record);
    record.selectedToolIds.push('mutated');
    const got = await store.get('user-1', 'client-1');
    expect(got?.selectedToolIds).toEqual(['notes:create']);
  });
});

describe('StorageConsentStore — key namespacing', () => {
  let adapter: MemoryStorageAdapter;

  beforeEach(async () => {
    adapter = new MemoryStorageAdapter();
    await adapter.connect();
  });

  afterEach(async () => {
    await adapter.disconnect();
  });

  it('prefixes keys with the default namespace for a raw adapter', async () => {
    const store = new StorageConsentStore(adapter);
    await store.set(makeRecord());
    const keys = await adapter.keys('*');
    expect(keys.some((k) => k.startsWith('remembered-consent:consent:user-1:client-1'))).toBe(true);
  });

  it('does not hand a record stored under the earlier key to another (user, client) pair', async () => {
    const store = new StorageConsentStore(adapter);
    const storedEarlier = makeRecord({ userSub: 'a:b', clientId: 'c' });
    await adapter.set('remembered-consent:consent:a:b:c', JSON.stringify(storedEarlier));

    expect(await store.get('a', 'b:c')).toBeNull();
  });

  it('still reads a record stored by an earlier version for a subject without a colon', async () => {
    const store = new StorageConsentStore(adapter);
    await adapter.set(
      'remembered-consent:consent:user-1:https://client.example/meta',
      JSON.stringify(makeRecord({ clientId: 'https://client.example/meta' })),
    );

    expect(await store.get('user-1', 'https://client.example/meta')).not.toBeNull();
  });

  it('honors a custom namespace', async () => {
    const store = new StorageConsentStore(adapter, { namespace: 'rc' });
    await store.set(makeRecord());
    const keys = await adapter.keys('*');
    expect(keys.some((k) => k.startsWith('rc:consent:user-1:client-1'))).toBe(true);
  });

  it('nests its namespace under a NamespacedStorage rather than manually prefixing', async () => {
    const namespaced = createNamespacedStorage(adapter, 'tenant:1');
    const store = new StorageConsentStore(namespaced);
    await store.set(makeRecord());
    expect(await store.get('user-1', 'client-1')).not.toBeNull();
    const keys = await adapter.keys('*');
    expect(keys.some((k) => k.startsWith('tenant:1:remembered-consent:consent:user-1:client-1'))).toBe(true);
  });
});
