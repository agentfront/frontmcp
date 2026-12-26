import type { FrontMcpContext } from '@frontmcp/sdk';

import { RememberAccessor } from '../providers/remember-accessor.provider';
import { RememberEraser } from '../providers/remember-eraser.provider';
import RememberMemoryProvider from '../providers/remember-memory.provider';
import { RememberIdentityError } from '../remember.errors';
import type { RememberPluginOptions } from '../remember.types';

const config = (overrides: Partial<RememberPluginOptions> = {}): RememberPluginOptions =>
  ({
    type: 'memory',
    keyPrefix: 'remember:',
    encryption: { enabled: true },
    skipLegacyPurge: true,
    ...overrides,
  }) as RememberPluginOptions;

interface Caller {
  sub?: string;
  session?: string;
  /** The issuer of the token: '' for a token without an `iss`, undefined for a user a host names without one. */
  iss?: string;
  tenant?: string;
}

function authInfoOf({ sub, session, iss, tenant }: Caller) {
  const user = sub ? { sub, ...(iss && { iss }) } : undefined;
  return {
    sessionId: session,
    clientId: sub ?? 'anon:x',
    ...(user && { user }),
    extra: { ...(sub && { sub, user }), ...(tenant && { tenant }), ...(iss === '' && { principalIssuer: '' }) },
  };
}

function contextOf(caller: Caller): FrontMcpContext {
  return { sessionId: caller.session ?? 'anon:x', authInfo: authInfoOf(caller) } as unknown as FrontMcpContext;
}

const valueKeys = (keys: string[]) => keys.filter((key) => !key.includes(':v2:owner:'));

describe('Remember eraseOwner() with issuer and tenant identities', () => {
  let store: RememberMemoryProvider;
  let eraser: RememberEraser;

  beforeEach(() => {
    store = new RememberMemoryProvider();
    eraser = new RememberEraser(store, config());
  });

  afterEach(async () => {
    await store.close();
  });

  async function storeAll(caller: Caller): Promise<RememberAccessor> {
    const accessor = new RememberAccessor(store, contextOf(caller), config());
    await accessor.set('draft', 'a');
    await accessor.set('theme', 'dark', { scope: 'user' });
    await accessor.set('step', 2, { scope: 'tool' });
    return accessor;
  }

  it("erases a user whose tokens name an issuer by userId and issuer, and not another issuer's user", async () => {
    const alice = await storeAll({ sub: 'alice', session: 's-a', iss: 'https://idp.example.com' });
    const otherAlice = await storeAll({ sub: 'alice', session: 's-b', iss: 'https://other.example.com' });

    await expect(eraser.eraseOwner({ userId: 'alice' })).resolves.toBe(0);
    await expect(eraser.eraseOwner({ userId: 'alice', issuer: 'https://idp.example.com' })).resolves.toBe(3);

    await expect(alice.get('theme', { scope: 'user' })).resolves.toBeUndefined();
    await expect(alice.get('draft')).resolves.toBeUndefined();
    await expect(otherAlice.get('theme', { scope: 'user' })).resolves.toBe('dark');
    await expect(otherAlice.get('draft')).resolves.toBe('a');
  });

  it('erases a user by the issuer with a slash at its end or without, however the tokens write it', async () => {
    const [slash, bare] = ['https://idp.example.com/', 'https://idp.example.com'];
    for (const [iss, issuer] of [
      [slash, bare],
      [bare, slash],
      [slash, slash],
    ]) {
      const alice = await storeAll({ sub: 'alice', session: 's-a', iss });
      const other = await storeAll({ sub: 'alice', session: 's-b', iss: 'https://other.example.com' });

      await expect(eraser.eraseOwner({ userId: 'alice', issuer })).resolves.toBe(3);

      expect([await alice.get('theme', { scope: 'user' }), await other.get('theme', { scope: 'user' })]).toEqual([
        undefined,
        'dark',
      ]);
    }
  });

  it.each([undefined, 'acme'])(
    "erases a user whose tokens have no issuer by the issuer '' (tenant: %s)",
    async (tenant) => {
      const nameless = await storeAll({ sub: 'alice', session: 's-a', iss: '', tenant });
      const named = await storeAll({ sub: 'alice', session: 's-b', tenant });
      const themes = async () => [
        await nameless.get('theme', { scope: 'user' }),
        await named.get('theme', { scope: 'user' }),
      ];

      await expect(eraser.eraseOwner({ userId: 'alice', issuer: '', tenant })).resolves.toBe(3);
      expect(await themes()).toEqual([undefined, 'dark']);
      await expect(eraser.eraseOwner({ userId: 'alice', tenant })).resolves.toBe(3);
      expect(await themes()).toEqual([undefined, undefined]);
    },
  );

  it('erases only the user named, also beside users whose ids begin with a sign', async () => {
    const callers = [
      { sub: 'alice', iss: '' },
      { sub: 'alice', iss: '', tenant: 'acme' },
      ...[':alice', '\u2205:alice', '\u2205\u2205:alice'].map((sub) => ({ sub })),
    ];
    const accessors = callers.map(
      (caller, i) => new RememberAccessor(store, contextOf({ ...caller, session: `s-${i}` }), config()),
    );
    for (const [i, accessor] of accessors.entries()) await accessor.set('theme', i, { scope: 'user' });
    const themes = () => Promise.all(accessors.map((accessor) => accessor.get('theme', { scope: 'user' })));

    expect(await themes()).toEqual([0, 1, 2, 3, 4]);
    await expect(eraser.eraseOwner({ userId: 'alice', issuer: '' })).resolves.toBe(1);
    expect(await themes()).toEqual([undefined, 1, 2, 3, 4]);
  });

  it('erases a user of a tenant by userId, issuer and tenant', async () => {
    const alice = await storeAll({ sub: 'alice', session: 's-a', iss: 'https://idp.example.com', tenant: 'acme' });
    const sameSubjectOtherTenant = await storeAll({
      sub: 'alice',
      session: 's-b',
      iss: 'https://idp.example.com',
      tenant: 'globex',
    });

    await expect(eraser.eraseOwner({ userId: 'alice', issuer: 'https://idp.example.com' })).resolves.toBe(0);
    await expect(
      eraser.eraseOwner({ userId: 'alice', issuer: 'https://idp.example.com', tenant: 'acme' }),
    ).resolves.toBe(3);

    await expect(alice.get('theme', { scope: 'user' })).resolves.toBeUndefined();
    await expect(sameSubjectOtherTenant.get('theme', { scope: 'user' })).resolves.toBe('dark');
  });

  it('erases the caller an auth info names, with the key the accessor stored under', async () => {
    const direct = { sub: 'alice', session: 's-a', iss: 'direct', tenant: 'acme' };
    const alice = await storeAll(direct);
    const bob = await storeAll({ sub: 'bob', session: 's-b', iss: 'direct', tenant: 'acme' });

    await expect(eraser.eraseOwner({ authInfo: authInfoOf(direct) })).resolves.toBe(3);

    await expect(alice.get('theme', { scope: 'user' })).resolves.toBeUndefined();
    await expect(alice.get('step', { scope: 'tool' })).resolves.toBeUndefined();
    await expect(bob.get('theme', { scope: 'user' })).resolves.toBe('dark');
    expect(valueKeys(await store.keys('remember:*'))).toHaveLength(3);
  });

  it("erases an anonymous caller's session from its auth info", async () => {
    const caller = { session: 's-x' };
    const anonymous = new RememberAccessor(store, contextOf(caller), config());
    await anonymous.set('draft', 'x');

    await expect(eraser.eraseOwner({ authInfo: authInfoOf(caller) })).resolves.toBe(1);
    await expect(anonymous.get('draft')).resolves.toBeUndefined();
  });

  it('lists and erases under a session id too long for one glob, as transparent auth issues', async () => {
    const longSession = `${'s'.repeat(300)}.${'x*'.repeat(150)}`;
    const signedIn = { sub: 'alice', session: longSession, iss: 'https://idp.example.com' };
    const alice = new RememberAccessor(store, contextOf(signedIn), config({ quota: { maxEntries: 10 } }));
    await alice.set('draft', 'a');
    await alice.set('step', 2, { scope: 'tool' });
    const other = new RememberAccessor(store, contextOf({ sub: 'bob', session: `${longSession}-other` }), config());
    await other.set('draft', 'b');

    await expect(alice.list()).resolves.toEqual(['draft']);
    await expect(alice.list({ pattern: 'dr*' })).resolves.toEqual(['draft']);
    await expect(eraser.eraseOwner({ authInfo: authInfoOf(signedIn) })).resolves.toBe(2);
    await expect(eraser.eraseOwner({ sessionId: `${longSession}-other` })).resolves.toBe(1);
    expect(valueKeys(await store.keys('remember:*'))).toEqual([]);
  });

  it('refuses an auth info with neither a signed-in user nor a verified session', async () => {
    await expect(eraser.eraseOwner({ authInfo: authInfoOf({}) })).rejects.toBeInstanceOf(RememberIdentityError);
  });
});
