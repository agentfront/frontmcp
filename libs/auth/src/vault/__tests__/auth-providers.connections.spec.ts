/**
 * Several connections of one caller with one provider (#1678): each named connection is kept, used and revoked on its
 * own under `<vault key>:<provider>:<connection>`, and the default connection keeps the key a credential always had.
 */
import { MemoryStorageAdapter, sha256Hex } from '@frontmcp/utils';

import {
  AuthInvalidInputError,
  CredentialChangeRefusedError,
  CredentialProviderFailedError,
} from '../../errors/auth-internal.errors';
import type { AuthorizationVault, Credential } from '../../session';
import { AuthProvidersAccessorImpl } from '../auth-providers.accessor.impl';
import { AuthProvidersRegistry } from '../auth-providers.registry';
import type {
  CredentialChangeEvent,
  CredentialFactoryContext,
  CredentialProviderConfig,
  CredentialRevokeContext,
  CredentialSource,
  CredentialSourceRequest,
  CredentialUseEvent,
} from '../auth-providers.types';
import { AuthProvidersVault } from '../auth-providers.vault';
import { CredentialCache } from '../credential-cache';
import {
  credentialNameOf,
  isCredentialConnection,
  namedConnectionOf,
  parseCredentialName,
} from '../credential-connection';
import { LazyCredentialLoader } from '../credential-loaders/lazy-loader';
import { createUpstreamRevoker } from '../credential-upstream-revoke';

const CALLER = { user: { sub: 'alice' }, sessionId: 'alice-session' };
const apiKey = (key: string): Credential => ({ type: 'api_key', key, headerName: 'X-Api-Key' });

function provider(extra: Partial<CredentialProviderConfig> = {}): CredentialProviderConfig {
  return { name: 'crm', scope: 'user', loading: 'lazy', connections: true, factory: async () => null, ...extra };
}

async function setUp(providers: CredentialProviderConfig[] = [provider()], source?: CredentialSource) {
  const storage = new MemoryStorageAdapter({ enableSweeper: false });
  await storage.connect();
  const registry = new AuthProvidersRegistry({ providers });
  const changes: CredentialChangeEvent[] = [];
  const uses: CredentialUseEvent[] = [];
  const vault = new AuthProvidersVault(storage, {
    pepper: 'connections-spec',
    source,
    onChange: (event) => void changes.push(event),
    knownProviders: () => registry.getNames(),
    connectionProviders: (scope) =>
      registry
        .getByScope(scope)
        .filter(({ connections }) => connections)
        .map(({ name }) => name),
    upstreamRevoker: createUpstreamRevoker(registry, undefined, (use) => void uses.push(use)),
  });
  const accessorOf = () =>
    new AuthProvidersAccessorImpl(
      registry,
      vault,
      new CredentialCache(),
      new LazyCredentialLoader(),
      { sessionId: 'alice-session', userSub: 'alice', vault: {} as AuthorizationVault },
      undefined,
      CALLER,
      source,
      undefined,
      (use) => void uses.push(use),
    );
  return { storage, vault, accessor: accessorOf(), accessorOf, changes, uses };
}

describe('connection ids', () => {
  it('take 1 to 64 letters, digits, _ or -, starting with a letter or a digit', () => {
    expect(['work', 'Work_2', '0', 'a'.repeat(64), 'personal-gmail'].every(isCredentialConnection)).toBe(true);
    expect(['', '-work', 'a'.repeat(65), 'a:b', 'me@example.com', 'a b', 'ü', 5].some(isCredentialConnection)).toBe(
      false,
    );
  });

  it("read unset and 'default' as the default connection, and refuse any other value that is no id", () => {
    expect([namedConnectionOf(undefined), namedConnectionOf('default'), namedConnectionOf('work')]).toEqual([
      undefined,
      undefined,
      'work',
    ]);
    expect(() => namedConnectionOf('a:b')).toThrow(AuthInvalidInputError);
  });

  it('name a credential <provider>:<connection>, and the default connection by the provider alone', () => {
    expect([credentialNameOf('crm'), credentialNameOf('crm', 'work')]).toEqual(['crm', 'crm:work']);
    expect([parseCredentialName('crm'), parseCredentialName('crm:work')]).toEqual([
      { provider: 'crm' },
      { provider: 'crm', connection: 'work' },
    ]);
  });
});

describe('the registry', () => {
  it('refuses a provider name with ":", and connections on a global provider', () => {
    expect(() => new AuthProvidersRegistry({ providers: [provider({ name: 'crm:eu', connections: false })] })).toThrow(
      'a provider name cannot hold ":"',
    );
    expect(() => new AuthProvidersRegistry({ providers: [provider({ scope: 'global' })] })).toThrow(
      'connections is for a provider whose scope is user or session',
    );
  });
});

describe('two connections of one caller and provider', () => {
  it('are stored, used and revoked independently, and the default connection stays apart', async () => {
    const { accessor, accessorOf, changes } = await setUp();
    await accessor.set('crm', apiKey('ck_personal_0001'), { connection: 'personal' });
    await accessor.set('crm', apiKey('ck_work_0002'), { connection: 'work' });

    const fresh = accessorOf();
    const keyOf = async (connection?: string) => {
      const resolved = await fresh.get('crm', connection === undefined ? undefined : { connection });
      return resolved?.credential.type === 'api_key' ? `${resolved.credential.key}@${resolved.connection}` : null;
    };
    expect([await keyOf('personal'), await keyOf('work'), await keyOf(), await keyOf('default')]).toEqual([
      'ck_personal_0001@personal',
      'ck_work_0002@work',
      null,
      null,
    ]);
    expect(await fresh.headers('crm', { connection: 'work' })).toEqual({ 'X-Api-Key': 'ck_work_0002' });

    await accessor.revoke('crm', { connection: 'work' });

    const after = accessorOf();
    expect(await after.has('crm', { connection: 'work' })).toBe(false);
    expect(await after.has('crm', { connection: 'personal' })).toBe(true);
    expect(changes.map(({ type, providers, connection }) => ({ type, providers, connection }))).toEqual([
      { type: 'set', providers: ['crm'], connection: 'personal' },
      { type: 'set', providers: ['crm'], connection: 'work' },
      { type: 'revoked', providers: ['crm'], connection: 'work' },
    ]);
  });

  it('are all revoked by revokeAll(), which reports the provider once', async () => {
    const { accessor, accessorOf } = await setUp();
    await accessor.set('crm', apiKey('ck_default_0000'));
    await accessor.set('crm', apiKey('ck_work_0002'), { connection: 'work' });
    await accessor.set('crm', apiKey('ck_personal_0001'), { connection: 'personal' });

    expect(await accessor.revokeAll()).toEqual(['crm']);
    const after = accessorOf();
    expect([
      await after.has('crm'),
      await after.has('crm', { connection: 'work' }),
      await after.has('crm', { connection: 'personal' }),
    ]).toEqual([false, false, false]);
  });

  it('tell the factory, the source, onRevoke and the use events which connection they are about', async () => {
    const factoryConnections: Array<string | undefined> = [];
    const sourceRequests: CredentialSourceRequest[] = [];
    const revokedConnections: Array<string | undefined> = [];
    const source: CredentialSource = {
      get: async (request) => {
        sourceRequests.push(request);
        return null;
      },
      delete: async (request) => void sourceRequests.push(request),
    };
    const { accessor, uses } = await setUp(
      [
        provider({
          factory: async ({ connection }: CredentialFactoryContext) => {
            factoryConnections.push(connection);
            return apiKey(`ck_${connection ?? 'default'}_from_factory`);
          },
          onRevoke: async (_credential, { connection }: CredentialRevokeContext) =>
            void revokedConnections.push(connection),
        }),
      ],
      source,
    );

    await accessor.get('crm', { connection: 'work' });
    await accessor.get('crm');
    await accessor.revoke('crm', { connection: 'work' });
    await accessor.revokeAll();

    expect(factoryConnections).toEqual(['work', undefined]);
    expect(revokedConnections).toEqual(['work', undefined]);
    expect(sourceRequests.map(({ connection, allConnections }) => ({ connection, allConnections }))).toEqual([
      { connection: 'work', allConnections: undefined },
      { connection: undefined, allConnections: undefined },
      { connection: 'work', allConnections: undefined },
      { connection: undefined, allConnections: true },
    ]);
    expect(uses.filter(({ type }) => type === 'acquired').map(({ connection }) => connection)).toEqual([
      'work',
      undefined,
    ]);
  });
});

describe('a credential kept before connections', () => {
  it('reads as the default connection, under the key it always had', async () => {
    const { storage, vault, accessor } = await setUp();
    await vault.storeCredential('alice-session', 'crm', apiKey('ck_kept_by_1x'), 'user', 'alice');

    const resolved = await accessor.get('crm', { connection: 'default' });

    expect(resolved?.credential).toEqual(apiKey('ck_kept_by_1x'));
    expect(resolved?.connection).toBeUndefined();
    expect(await storage.exists(`authproviders:user:${sha256Hex('alice')}:crm`)).toBe(true);
    expect(await accessor.get('crm', { connection: 'work' })).toBeNull();
  });

  it('keeps a named connection under <vault key>:<provider>:<connection>, listed in the caller index', async () => {
    const { storage, accessor } = await setUp();
    await accessor.set('crm', apiKey('ck_work_0002'), { connection: 'work' });

    const vaultKey = `authproviders:user:${sha256Hex('alice')}`;
    expect(await storage.exists(`${vaultKey}:crm:work`)).toBe(true);
    expect(await storage.setMembers?.(`${vaultKey}#index`)).toEqual(['crm:work']);
  });
});

describe('a named connection', () => {
  it('is refused on a provider without connections: true, and an id that is no connection id is refused', async () => {
    const { accessor } = await setUp([provider({ connections: false })]);

    await expect(accessor.get('crm', { connection: 'work' })).rejects.toThrow(CredentialChangeRefusedError);
    await expect(accessor.set('crm', apiKey('ck_work_0002'), { connection: 'work' })).rejects.toThrow(
      'set connections: true on the provider',
    );
    await expect(accessor.get('crm', { connection: '../work' })).rejects.toThrow(AuthInvalidInputError);
    expect(await accessor.get('unregistered', { connection: 'work' })).toBeNull();
  });
});

describe('revokeAll() and a credential source', () => {
  it('drops every connection of a provider the source deleted, and keeps those of one it could not', async () => {
    const source: CredentialSource = {
      get: async () => null,
      delete: async ({ provider: name }) => {
        if (name === 'jira') throw new Error('source unavailable');
      },
    };
    const env = await setUp([provider(), provider({ name: 'jira' })], source);
    await env.accessor.set('crm', apiKey('crm-default-placeholder'));
    await env.accessor.set('crm', apiKey('crm-work-placeholder'), { connection: 'work' });
    await env.accessor.set('jira', apiKey('jira-work-placeholder'), { connection: 'work' });
    expect(await env.accessor.get('crm', { connection: 'work' })).not.toBeNull();

    await expect(env.accessor.revokeAll()).rejects.toThrow();

    expect(await env.accessor.get('crm', { connection: 'work' })).toBeNull();
    expect(await env.accessorOf().get('crm', { connection: 'work' })).toBeNull();
    expect(await env.accessorOf().get('crm')).toBeNull();
    expect((await env.accessorOf().get('jira', { connection: 'work' }))?.credential).toMatchObject({
      key: 'jira-work-placeholder',
    });
  });

  it('is refused while a source without delete() keeps a named connection the vault lists', async () => {
    const kept = new Map([['crm:work', apiKey('crm-work-from-source')]]);
    const source: CredentialSource = {
      get: async ({ provider: name, connection }) => kept.get(credentialNameOf(name, connection)) ?? null,
    };
    const env = await setUp([provider()], source);
    expect((await env.accessor.get('crm', { connection: 'work' }))?.credential).toMatchObject({
      key: 'crm-work-from-source',
    });

    await expect(env.accessor.revokeAll()).rejects.toThrow(CredentialChangeRefusedError);
    expect((await env.accessorOf().get('crm', { connection: 'work' }))?.credential).toMatchObject({
      key: 'crm-work-from-source',
    });
    kept.clear();
    await env.accessor.revokeAll();
  });
});

describe('a credential source that lists connections', () => {
  /** A source keeping `crm:work` and `crm:home` for alice, which the vault never kept. */
  function listingSource(steps: string[], withDelete = true, withDeleteUser = true): CredentialSource {
    const kept = new Map([
      ['crm:work', apiKey('crm-work-only-in-source')],
      ['crm:home', apiKey('crm-home-only-in-source')],
    ]);
    return {
      get: async ({ provider: name, connection }) => kept.get(credentialNameOf(name, connection)) ?? null,
      listConnections: async ({ provider: name, user }) => {
        steps.push(`list ${name} ${user?.sub}`);
        return user?.sub === 'alice' ? ['work', 'home', 'not an id'] : [];
      },
      ...(withDelete && {
        delete: async ({ allConnections }: CredentialSourceRequest) => {
          steps.push(`source.delete all=${allConnections === true}`);
          kept.clear();
        },
      }),
      ...(withDeleteUser && {
        deleteUser: async () => {
          steps.push('source.deleteUser');
          kept.clear();
        },
      }),
    };
  }

  function revoking(revoked: Array<[string | undefined, string, string]>) {
    return async (credential: Credential, { connection, reason }: CredentialRevokeContext) =>
      void revoked.push([connection, credential.type === 'api_key' ? credential.key : '', reason]);
  }

  it('lets revokeAll() revoke upstream each connection only the source keeps, then delete them there', async () => {
    const steps: string[] = [];
    const revoked: Array<[string | undefined, string, string]> = [];
    const env = await setUp([provider({ onRevoke: revoking(revoked) })], listingSource(steps));

    await env.accessor.revokeAll();

    expect(revoked.sort()).toEqual([
      ['home', 'crm-home-only-in-source', 'revoke-all'],
      ['work', 'crm-work-only-in-source', 'revoke-all'],
    ]);
    expect(steps).toEqual(['list crm alice', 'source.delete all=true']);
    expect(await env.accessorOf().get('crm', { connection: 'work' })).toBeNull();
  });

  it('lets deleteUser() revoke upstream each connection only the source keeps, before the source deletes the user', async () => {
    const steps: string[] = [];
    const revoked: Array<[string | undefined, string, string]> = [];
    const env = await setUp([provider({ onRevoke: revoking(revoked) })], listingSource(steps));

    await env.vault.deleteUser({ sub: 'alice' });

    expect(revoked.sort()).toEqual([
      ['home', 'crm-home-only-in-source', 'user-deleted'],
      ['work', 'crm-work-only-in-source', 'user-deleted'],
    ]);
    expect(steps).toEqual(['list crm alice', 'source.deleteUser']);
  });

  it.each(['listConnections', 'get'] as const)(
    'fails deleteUser() and deletes nothing while %s() of the source fails, whatever strictRevoke says',
    async (failing) => {
      const deleteUser = jest.fn(async () => undefined);
      const source: CredentialSource = {
        get: async ({ connection }) => (connection ? apiKey('crm-work-only-in-source') : null),
        listConnections: async () => ['work'],
        deleteUser,
      };
      const onRevoke = jest.fn(async (_credential: Credential) => undefined);
      const env = await setUp([provider({ onRevoke })], source);
      await env.accessor.set('crm', apiKey('crm-kept-in-vault'));
      const works = source[failing];
      source[failing] = async () => {
        throw new Error('source unavailable');
      };

      await expect(env.vault.deleteUser({ sub: 'alice' })).rejects.toThrow(CredentialProviderFailedError);
      expect(deleteUser).not.toHaveBeenCalled();
      expect(await env.accessorOf().has('crm')).toBe(true);

      Object.assign(source, { [failing]: works });
      expect(await env.vault.deleteUser({ sub: 'alice' })).toEqual(['crm']);
      expect(onRevoke.mock.calls.map(([credential]) => credential)).toContainEqual(apiKey('crm-work-only-in-source'));
    },
  );

  it('asks a source with deleteUser() for no connections of a provider without onRevoke', async () => {
    const listConnections = jest.fn(async () => Promise.reject(new Error('not supported')));
    const deleteUser = jest.fn(async () => undefined);
    const revoking = provider({ name: 'mail', onRevoke: async () => undefined });
    const env = await setUp([provider(), revoking], { get: async () => null, listConnections, deleteUser });

    await expect(env.vault.deleteUser({ sub: 'alice' })).rejects.toThrow(CredentialProviderFailedError);

    expect(listConnections.mock.calls).toEqual([[expect.objectContaining({ provider: 'mail' })]]);
    expect(deleteUser).not.toHaveBeenCalled();
  });

  describe('for a user whose issuer is written with and without a slash at its end', () => {
    const slashed = 'https://partner.example.com/';
    const setUpSource = async (isListing = () => true) => {
      const steps: string[] = [];
      const source: CredentialSource = {
        get: async ({ connection }) => (connection ? apiKey(`crm-${connection}-placeholder`) : null),
        listConnections: async ({ user }) => {
          if (!isListing()) throw new Error('down');
          return user?.principalIssuer === slashed ? ['work'] : [];
        },
        deleteUser: async ({ principalIssuer }) => {
          if (principalIssuer === slashed) steps.push('source.deleteUser');
        },
      };
      const onRevoke = async (_credential: Credential, { connection }: CredentialRevokeContext) =>
        void steps.push(`onRevoke ${connection}`);
      return { steps, vault: (await setUp([provider({ onRevoke, strictRevoke: true })], source)).vault };
    };

    it('revokes upstream what a source keeps under either, before it deletes any', async () => {
      const { steps, vault } = await setUpSource();

      await vault.deleteUser({ sub: 'alice', principalIssuer: slashed });

      expect(steps).toEqual(['onRevoke work', 'source.deleteUser']);
    });

    it('deletes nothing when the source fails to list the connections of the other one', async () => {
      let lists = 0;
      const { steps, vault } = await setUpSource(() => ++lists !== 2);

      await expect(vault.deleteUser({ sub: 'alice', principalIssuer: slashed })).rejects.toThrow();

      expect(steps).toEqual(['onRevoke work']);
    });
  });

  it('refuses deleteUser() while a source without deleteUser() keeps a connection it lists, before revoking anything', async () => {
    const steps: string[] = [];
    const revoked: Array<[string | undefined, string, string]> = [];
    const env = await setUp([provider({ onRevoke: revoking(revoked) })], listingSource(steps, true, false));
    await env.accessor.set('crm', apiKey('crm-kept-in-vault'));

    await expect(env.vault.deleteUser({ sub: 'alice' })).rejects.toThrow(CredentialChangeRefusedError);

    expect(revoked).toEqual([]);
    expect(steps).toEqual(['list crm alice']);
    expect((await env.accessorOf().get('crm'))?.credential).toEqual(apiKey('crm-kept-in-vault'));
  });

  it('refuses deleteUser() while a source without deleteUser() keeps an expired connection onRevoke would revoke', async () => {
    const revoked: Array<[string | undefined, string, string]> = [];
    const expired: Credential = { type: 'bearer', token: 'crm-work-expired', expiresAt: Date.now() - 1000 };
    const source: CredentialSource = {
      get: async ({ connection }) => (connection === 'work' ? expired : null),
      listConnections: async () => ['work'],
    };
    const env = await setUp([provider({ onRevoke: revoking(revoked) })], source);

    await expect(env.vault.deleteUser({ sub: 'alice' })).rejects.toThrow('has no deleteUser()');

    expect(revoked).toEqual([]);
  });

  it('deletes a user when a source without deleteUser() keeps only an expired connection of a provider without onRevoke', async () => {
    const expired: Credential = { type: 'bearer', token: 'crm-work-expired', expiresAt: Date.now() - 1000 };
    const source: CredentialSource = {
      get: async ({ connection }) => (connection === 'work' ? expired : null),
      listConnections: async () => ['work'],
    };
    const env = await setUp([provider()], source);

    await expect(env.vault.deleteUser({ sub: 'alice' })).resolves.toEqual([]);
  });

  it('lets revokeAll() revoke upstream no credential only a source without delete() keeps', async () => {
    const revoked: Array<[string | undefined, string, string]> = [];
    let reads = 0;
    const source: CredentialSource = {
      get: async ({ connection }) => (connection === 'work' && ++reads > 1 ? apiKey('crm-work-only-in-source') : null),
      listConnections: async () => ['work'],
    };
    const env = await setUp([provider({ onRevoke: revoking(revoked) })], source);

    await env.accessor.revokeAll();

    expect(revoked).toEqual([]);
  });

  it('refuses revokeAll() while a source without delete() keeps a connection it lists', async () => {
    const env = await setUp([provider()], listingSource([], false));

    await expect(env.accessor.revokeAll()).rejects.toThrow(CredentialChangeRefusedError);
  });

  it('with strictRevoke, fails revokeAll() and deletes nothing when the source cannot list them', async () => {
    const source: CredentialSource = {
      get: async () => null,
      listConnections: async () => {
        throw new Error('source unavailable');
      },
      delete: jest.fn(async () => undefined),
    };
    const env = await setUp([provider({ onRevoke: async () => undefined, strictRevoke: true })], source);
    await env.accessor.set('crm', apiKey('crm-kept-in-vault'));

    await expect(env.accessor.revokeAll()).rejects.toThrow(CredentialProviderFailedError);
    expect(source.delete).not.toHaveBeenCalled();
    expect(await env.accessorOf().has('crm')).toBe(true);
  });
});
