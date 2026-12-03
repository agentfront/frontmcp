/**
 * Owner isolation (#1677): a caller can't read, set, rotate, revoke or connect another caller's credential, and gets the
 * same answers as for a credential that doesn't exist, whether the two differ by subject, by issuer or by tenant.
 */
import 'reflect-metadata';

import { type CredentialProviderConfig } from '@frontmcp/auth';

import {
  apiKey,
  connectLinkOf,
  keyOf,
  memoryStore,
  serverOn,
  settle,
  type Caller,
  type ServerInstance,
} from './vault-suites.helpers';

const crm: CredentialProviderConfig = {
  name: 'crm',
  scope: 'user',
  loading: 'lazy',
  factory: async () => null,
  connect: {
    label: 'CRM API key',
    verify: async ({ value }) => ({ ok: true, credential: apiKey(value) }),
  },
};

const notes: CredentialProviderConfig = { name: 'notes', scope: 'session', loading: 'lazy', factory: async () => null };

const OWNER_KEY = 'owner-key';

async function serverWithOwnerCredentials(owner?: Caller): Promise<ServerInstance> {
  const server = serverOn(await memoryStore(), [crm, notes]);
  if (owner) {
    const accessor = await server.accessor(owner);
    await accessor.set('crm', apiKey(OWNER_KEY));
    await accessor.set('notes', apiKey(OWNER_KEY));
  }
  return server;
}

/** Everything a caller can do with a provider's credential, in order, and what each answered. */
async function everythingAs(server: ServerInstance, caller: Caller, provider: string) {
  const read = await server.accessor(caller);
  const answers = {
    get: await keyOf(read, provider),
    has: await read.has(provider),
    headers: await read.headers(provider),
    available: await read.listAvailable(),
    refresh: await read.refresh(provider),
    revoke: await settle(read.revoke(provider)),
    revokeAll: await settle((await server.accessor(caller)).revokeAll()),
    rotate: await settle((await server.accessor(caller)).rotate(provider, apiKey('rotated'))),
    afterRotate: await keyOf(await server.accessor(caller), provider),
    set: await settle((await server.accessor(caller)).set(provider, apiKey('set'))),
    afterSet: await keyOf(await server.accessor(caller), provider),
    connect: await connectAndRead(server, caller, provider),
  };
  return answers;
}

/** Connect through the caller's own link, and read what the caller then has. */
async function connectAndRead(server: ServerInstance, caller: Caller, provider: string) {
  const link = await connectLinkOf(server, provider, caller);
  if (!link || 'signInRequired' in link) return { link };
  return {
    linkSub: link.user.sub,
    completed: await server.connect.complete(link, 'connected'),
    after: await keyOf(await server.accessor(caller), provider),
  };
}

describe.each<[string, Caller, Caller]>([
  ['subjects', { sub: 'alice' }, { sub: 'bob' }],
  ['issuers', { sub: 'alice' }, { sub: 'alice', principalIssuer: 'https://other-idp.example.com' }],
  ['tenants', { sub: 'alice', tenant: 'acme' }, { sub: 'alice', tenant: 'globex' }],
])('callers of different %s', (_, owner, other) => {
  it.each(['crm', 'notes'])(
    "get the same answers for the owner's %s credential as for one that doesn't exist, and leave it as it was",
    async (provider) => {
      const withOwner = await serverWithOwnerCredentials(owner);
      const withoutOwner = await serverWithOwnerCredentials();

      const answers = await everythingAs(withOwner, other, provider);

      expect(answers).toEqual(await everythingAs(withoutOwner, other, provider));
      expect(answers.get).toBeNull();
      const ownerNow = await withOwner.accessor(owner);
      expect({ crm: await keyOf(ownerNow, 'crm'), notes: await keyOf(ownerNow, 'notes') }).toEqual({
        crm: OWNER_KEY,
        notes: OWNER_KEY,
      });
    },
  );

  it("never connect the owner's credential, and the owner's link connects only the owner's", async () => {
    const server = await serverWithOwnerCredentials(owner);
    const otherLink = await connectLinkOf(server, 'crm', other);
    const ownerLink = await connectLinkOf(server, 'crm', owner);
    if (!otherLink || 'signInRequired' in otherLink || !ownerLink || 'signInRequired' in ownerLink) {
      throw new Error('expected connect links');
    }

    expect(await server.connect.complete(otherLink, 'other-connected')).toEqual({ ok: true });
    expect(await keyOf(await server.accessor(owner), 'crm')).toBe(OWNER_KEY);
    expect(await server.connect.complete(ownerLink, 'owner-connected')).toEqual({ ok: true });

    expect(await keyOf(await server.accessor(other), 'crm')).toBe('other-connected');
    expect(await keyOf(await server.accessor(owner), 'crm')).toBe('owner-connected');
  });
});
