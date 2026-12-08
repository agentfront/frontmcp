/**
 * Boundary (#1677): every flow that touches the vault refuses a caller without an identity, a request without a token
 * or with an anonymous subject: it changes nothing, reads nothing a signed-in caller keeps, and stores nothing.
 */
import 'reflect-metadata';

import {
  CredentialChangeRefusedError,
  type CredentialProviderConfig,
  type CredentialSource,
  type CredentialSourceRequest,
} from '@frontmcp/auth';
import { base64urlEncode, signData, type MemoryStorageAdapter } from '@frontmcp/utils';

import {
  apiKey,
  connectLinkOf,
  keyOf,
  memoryStore,
  serverOn,
  type Caller,
  type ServerInstance,
} from './vault-suites.helpers';

const alice: Caller = { sub: 'alice' };

/** What a provider's factory and refresh hand out: a credential, so a flow that stored it would show. */
const fromFactory = async () => apiKey('from-factory');

const crm: CredentialProviderConfig = {
  name: 'crm',
  scope: 'user',
  loading: 'lazy',
  factory: fromFactory,
  refresh: fromFactory,
  connect: { label: 'CRM API key', verify: async ({ value }) => ({ ok: true, credential: apiKey(value) }) },
};

const notes: CredentialProviderConfig = {
  name: 'notes',
  scope: 'session',
  loading: 'lazy',
  factory: fromFactory,
  refresh: fromFactory,
};

async function serverWithAliceCredentials(
  source?: CredentialSource,
): Promise<{ server: ServerInstance; storage: MemoryStorageAdapter }> {
  const storage = await memoryStore();
  const server = serverOn(storage, [crm, notes], source);
  const accessor = await server.accessor(alice);
  await accessor.set('crm', apiKey('alice-crm'));
  await accessor.set('notes', apiKey('alice-notes'));
  return { server, storage };
}

/** Every key in the store and its value, to show that nothing was written or deleted. */
async function snapshotOf(storage: MemoryStorageAdapter): Promise<Record<string, string | null>> {
  const keys = (await storage.keys('*')).sort();
  return Object.fromEntries(await Promise.all(keys.map(async (key) => [key, await storage.get(key)] as const)));
}

describe.each<[string, Caller | undefined]>([
  ['without a token', undefined],
  ['with an anonymous subject', { sub: 'anon:7f3c' }],
])('a caller %s', (_, nobody) => {
  it.each(['crm', 'notes'])(
    'is refused set, rotate and revoke of a %s credential, and changes nothing',
    async (provider) => {
      const { server, storage } = await serverWithAliceCredentials();
      const before = await snapshotOf(storage);
      const accessor = await server.accessor(nobody);

      await expect(accessor.set(provider, apiKey('nobody'))).rejects.toBeInstanceOf(CredentialChangeRefusedError);
      await expect(accessor.rotate(provider, apiKey('nobody'))).rejects.toBeInstanceOf(CredentialChangeRefusedError);
      await expect(accessor.revoke(provider)).rejects.toBeInstanceOf(CredentialChangeRefusedError);
      expect(await accessor.revokeAll()).toEqual([]);

      expect(await snapshotOf(storage)).toEqual(before);
    },
  );

  it.each(['crm', 'notes'])(
    'reads no kept %s credential and stores none on get, has, headers and refresh',
    async (provider) => {
      const { server, storage } = await serverWithAliceCredentials();
      const before = await snapshotOf(storage);
      const accessor = await server.accessor(nobody);

      const answers = {
        has: await accessor.has(provider),
        available: await accessor.listAvailable(),
        get: await keyOf(accessor, provider),
        headers: await (await server.accessor(nobody)).headers(provider),
        refresh: (await (await server.accessor(nobody)).refresh(provider))?.credential,
      };

      expect(answers).toEqual({
        get: 'from-factory',
        has: false,
        headers: { 'X-Api-Key': 'from-factory' },
        refresh: apiKey('from-factory'),
        available: [],
      });
      expect(await keyOf(await server.accessor(nobody), provider)).toBe('from-factory');
      expect(await snapshotOf(storage)).toEqual(before);
    },
  );

  it('has revokeAll() ask the credential source to delete its session credentials, and writes nothing to the store', async () => {
    const deleted: CredentialSourceRequest[] = [];
    const source: CredentialSource = {
      get: async () => apiKey('from-source'),
      delete: async (request) => void deleted.push(request),
    };
    const { server, storage } = await serverWithAliceCredentials(source);
    const before = await snapshotOf(storage);
    const accessor = await server.accessor(nobody);

    expect(await accessor.revokeAll()).toEqual([]);

    expect(deleted.map(({ provider, scope }) => ({ provider, scope }))).toEqual([
      { provider: 'notes', scope: 'session' },
    ]);
    expect(deleted[0].sessionId).toMatch(/^unidentified:/);
    expect(await snapshotOf(storage)).toEqual(before);
  });

  it('is refused revokeAll() while a credential source without delete() answers a live credential for it', async () => {
    const { server, storage } = await serverWithAliceCredentials({ get: async () => apiKey('from-source') });
    const before = await snapshotOf(storage);
    const accessor = await server.accessor(nobody);

    expect(await keyOf(accessor, 'notes')).toBe('from-source');
    await expect(accessor.revokeAll()).rejects.toBeInstanceOf(CredentialChangeRefusedError);
    expect(await snapshotOf(storage)).toEqual(before);
  });

  it('drops a credential its own get() was loading from the source when its revokeAll() deletes it', async () => {
    const kept = new Map([['docs', apiKey('from-source')]]);
    let release = () => undefined as void;
    let arrived = () => undefined as void;
    const reading = new Promise<void>((resolve) => (arrived = resolve));
    const held = new Promise<void>((resolve) => (release = resolve));
    const source: CredentialSource = {
      get: async ({ provider }) => {
        const credential = kept.get(provider) ?? null;
        arrived();
        await held;
        return credential;
      },
      delete: async ({ provider }) => void kept.delete(provider),
    };
    const docs: CredentialProviderConfig = {
      name: 'docs',
      scope: 'session',
      loading: 'lazy',
      factory: async () => null,
    };
    const storage = await memoryStore();
    const before = await snapshotOf(storage);
    const accessor = await serverOn(storage, [docs], source).accessor(nobody);

    const loading = keyOf(accessor, 'docs');
    await reading;
    expect(await accessor.revokeAll()).toEqual([]);
    release();

    expect(await loading).toBeNull();
    expect(await keyOf(accessor, 'docs')).toBeNull();
    expect(await snapshotOf(storage)).toEqual(before);
  });

  it('gets no connect link, only a sign-in request', async () => {
    const { server } = await serverWithAliceCredentials();

    expect(await connectLinkOf(server, 'crm', nobody)).toEqual({ signInRequired: true });
  });
});

describe('a connect link of the 1.x kind', () => {
  it('is not accepted, so a link made on either side of a rolling upgrade works only where it was made', async () => {
    const { server } = await serverWithAliceCredentials();
    const link = await connectLinkOf(server, 'crm', alice);
    expect(link).toMatchObject({ kind: 'authproviders-connect.v2', provider: 'crm' });

    const legacy = base64urlEncode(
      new TextEncoder().encode(
        signData({ ...link, kind: 'authproviders-connect', confirm: true }, { secret: 's'.repeat(64) }),
      ),
    );
    expect(server.connect.verify(legacy)).toBeUndefined();
  });
});

describe('a connect link without a signed-in user', () => {
  it('is not accepted, even signed with the server secret', async () => {
    const { server } = await serverWithAliceCredentials();
    const unsigned = {
      kind: 'authproviders-connect.v2',
      provider: 'crm',
      account: 'x',
      jti: 'j',
      exp: Date.now() + 60_000,
    };

    for (const user of [undefined, {}, { sub: 42 }]) {
      const token = base64urlEncode(
        new TextEncoder().encode(signData({ ...unsigned, user }, { secret: 's'.repeat(64) })),
      );
      expect(server.connect.verify(token)).toBeUndefined();
    }
  });
});
