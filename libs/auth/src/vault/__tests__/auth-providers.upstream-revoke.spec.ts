/**
 * A provider's `onRevoke` (#1674): it revokes the credential upstream on `revoke()`, `revokeAll()` and `deleteUser()`,
 * before the source and the vault delete their copies. A failure is logged without its message and reported, and the
 * copies are still deleted, unless `strictRevoke` is set: then nothing is deleted and the failure is thrown.
 */
import { MemoryStorageAdapter } from '@frontmcp/utils';

import type { AuthLogger } from '../../common/auth-logger.interface';
import {
  CredentialChangeRefusedError,
  CredentialProviderFailedError,
  CredentialStorageError,
} from '../../errors/auth-internal.errors';
import type { AuthorizationVault, Credential } from '../../session';
import { AuthProvidersAccessorImpl } from '../auth-providers.accessor.impl';
import { AuthProvidersRegistry } from '../auth-providers.registry';
import type {
  CredentialProviderConfig,
  CredentialRevokeContext,
  CredentialSource,
  CredentialUseEvent,
} from '../auth-providers.types';
import { AuthProvidersVault } from '../auth-providers.vault';
import { CredentialCache } from '../credential-cache';
import { LazyCredentialLoader } from '../credential-loaders/lazy-loader';
import { createUpstreamRevoker, UPSTREAM_REVOKE_TIMEOUT_MS } from '../credential-upstream-revoke';

const CRM_TOKEN = 'crm-placeholder-upstream-token';
const CALLER = { user: { sub: 'alice' }, sessionId: 'alice-session' };

type Revoked = { provider: string; token: string; context: Omit<CredentialRevokeContext, 'signal'> };

function provider(name: string, extra: Partial<CredentialProviderConfig> = {}): CredentialProviderConfig {
  return { name, scope: 'user', loading: 'lazy', factory: async () => null, ...extra };
}

async function setUp(providers: CredentialProviderConfig[], source?: CredentialSource, steps: string[] = []) {
  const storage = new MemoryStorageAdapter({ enableSweeper: false });
  await storage.connect();
  const registry = new AuthProvidersRegistry({ providers });
  const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const uses: CredentialUseEvent[] = [];
  const vault = new AuthProvidersVault(storage, {
    pepper: 'upstream-revoke-spec',
    source,
    knownProviders: () => registry.getNames(),
    connectionProviders: (scope) =>
      registry.getNames().filter((name) => {
        const config = registry.get(name);
        return config?.connections === true && config.scope === scope;
      }),
    upstreamRevoker: createUpstreamRevoker(registry, logger as unknown as AuthLogger, (use) => void uses.push(use)),
  });
  jest.spyOn(storage, 'delete').mockImplementation(async (key) => {
    steps.push(`vault.delete ${key.slice(key.lastIndexOf(':') + 1)}`);
    return MemoryStorageAdapter.prototype.delete.call(storage, key);
  });
  jest.spyOn(storage, 'deleteIfEquals').mockImplementation(async (key, expected) => {
    if (!key.includes('#')) steps.push(`vault.delete ${key.slice(key.lastIndexOf(':') + 1)}`);
    return MemoryStorageAdapter.prototype.deleteIfEquals.call(storage, key, expected);
  });
  const accessor = new AuthProvidersAccessorImpl(
    registry,
    vault,
    new CredentialCache(),
    new LazyCredentialLoader(),
    { sessionId: 'alice-session', userSub: 'alice', vault: {} as AuthorizationVault },
    undefined,
    CALLER,
    source,
  );
  return { accessor, vault, logger, uses, storage, registry };
}

function recording(revoked: Revoked[], steps?: string[]) {
  return async (credential: Credential, { signal, ...context }: CredentialRevokeContext) => {
    expect(signal).toBeInstanceOf(AbortSignal);
    steps?.push(`onRevoke ${context.provider}`);
    revoked.push({ provider: context.provider, token: credential.type === 'bearer' ? credential.token : '', context });
  };
}

const failing = async () => {
  throw Object.assign(new Error(`revocation endpoint refused token=${CRM_TOKEN}`), { status: 503 });
};

describe('onRevoke', () => {
  it('runs on revoke() with the kept credential, before the source and the vault delete it', async () => {
    const revoked: Revoked[] = [];
    const steps: string[] = [];
    const source: CredentialSource = {
      get: async () => null,
      delete: async ({ provider: name }) => void steps.push(`source.delete ${name}`),
    };
    const crm = provider('crm', { metadata: { revocationUrl: 'https://crm.example.com/revoke' } });
    const env = await setUp([{ ...crm, onRevoke: recording(revoked, steps) }], source, steps);
    await env.accessor.set('crm', { type: 'bearer', token: CRM_TOKEN });
    steps.length = 0;

    await env.accessor.revoke('crm');

    expect(revoked).toEqual([
      {
        provider: 'crm',
        token: CRM_TOKEN,
        context: {
          provider: 'crm',
          scope: 'user',
          reason: 'revoke',
          caller: CALLER,
          metadata: { revocationUrl: 'https://crm.example.com/revoke' },
        },
      },
    ]);
    expect(steps).toEqual(['onRevoke crm', 'source.delete crm', 'vault.delete crm']);
    expect(await env.accessor.has('crm')).toBe(false);
  });

  it('runs on revokeAll() for each kept credential that has one, and on deleteUser() before the source', async () => {
    const revoked: Revoked[] = [];
    const steps: string[] = [];
    const source: CredentialSource = {
      get: async () => null,
      delete: async () => undefined,
      deleteUser: async () => void steps.push('source.deleteUser'),
    };
    const env = await setUp(
      [
        provider('crm', { onRevoke: recording(revoked, steps) }),
        provider('notes', { scope: 'session', onRevoke: recording(revoked, steps) }),
        provider('jira'),
      ],
      source,
    );
    await env.accessor.set('crm', { type: 'bearer', token: CRM_TOKEN });
    await env.accessor.set('notes', { type: 'bearer', token: 'notes-placeholder' });
    await env.accessor.set('jira', { type: 'bearer', token: 'jira-placeholder' });

    expect((await env.accessor.revokeAll()).sort()).toEqual(['crm', 'jira', 'notes']);
    expect(revoked.map(({ provider: name, context }) => [name, context.reason]).sort()).toEqual([
      ['crm', 'revoke-all'],
      ['notes', 'revoke-all'],
    ]);

    await env.accessor.set('crm', { type: 'bearer', token: 'crm-again' });
    steps.length = 0;
    expect(await env.vault.deleteUser({ sub: 'alice' })).toEqual(['crm']);
    expect(steps).toEqual(['onRevoke crm', 'source.deleteUser']);
    expect(revoked.at(-1)).toMatchObject({ token: 'crm-again', context: { reason: 'user-deleted' } });
  });

  it('is not run for a credential nothing keeps', async () => {
    const onRevoke = jest.fn();
    const env = await setUp([provider('crm', { onRevoke })]);

    await env.accessor.revoke('crm');
    await env.accessor.revokeAll();

    expect(onRevoke).not.toHaveBeenCalled();
  });

  it('logs a failure without its message, reports it, and still deletes the credential', async () => {
    const env = await setUp([provider('crm', { onRevoke: failing })]);
    await env.accessor.set('crm', { type: 'bearer', token: CRM_TOKEN });

    await env.accessor.revoke('crm');

    expect(await env.accessor.has('crm')).toBe(false);
    expect(env.uses).toEqual([
      {
        type: 'revoke-error',
        providers: ['crm'],
        caller: CALLER,
        at: expect.any(Number),
        reason: 'revoke',
        errorId: expect.stringMatching(/^err_/),
      },
    ]);
    expect(env.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('The credential of auth provider "crm" could not be revoked upstream'),
      { name: 'Error', status: 503 },
    );
    expect(JSON.stringify(env.logger.warn.mock.calls)).not.toContain(CRM_TOKEN);
    expect(JSON.stringify(env.logger.debug.mock.calls)).not.toContain(CRM_TOKEN);
  });

  it('with strictRevoke, throws the failure and deletes nothing, so calling again retries', async () => {
    const revoked: Revoked[] = [];
    const onRevoke = jest.fn<Promise<void>, []>(failing);
    const env = await setUp([
      provider('crm', { onRevoke, strictRevoke: true }),
      provider('jira', { onRevoke: recording(revoked) }),
    ]);
    await env.accessor.set('crm', { type: 'bearer', token: CRM_TOKEN });
    await env.accessor.set('jira', { type: 'bearer', token: 'jira-placeholder' });

    const single = await env.accessor.revoke('crm').catch((error: unknown) => error);
    const all = await env.accessor.revokeAll().catch((error: unknown) => error);
    const deleted = await env.vault.deleteUser({ sub: 'alice' }).catch((error: unknown) => error);

    for (const error of [single, all, deleted]) {
      expect(error).toBeInstanceOf(CredentialProviderFailedError);
      expect(error).toMatchObject({ provider: 'crm', stage: 'revoke', failure: { name: 'Error', status: 503 } });
    }
    expect(await env.accessor.has('crm')).toBe(true);
    expect(await env.accessor.has('jira')).toBe(true);
    expect(revoked.map(({ context }) => context.reason)).toEqual(['revoke-all', 'user-deleted']);

    onRevoke.mockResolvedValue(undefined);
    expect((await env.accessor.revokeAll()).sort()).toEqual(['crm', 'jira']);
  });

  it('counts an onRevoke that runs longer than the timeout as failed, and aborts its signal', async () => {
    jest.useFakeTimers({ doNotFake: ['Date', 'performance'] });
    try {
      let signal: AbortSignal | undefined;
      const env = await setUp([
        provider('crm', {
          strictRevoke: true,
          onRevoke: (_credential, context) => {
            signal = context.signal;
            return new Promise(() => undefined);
          },
        }),
      ]);
      await env.accessor.set('crm', { type: 'bearer', token: CRM_TOKEN });

      const revoking = env.accessor.revoke('crm').catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(UPSTREAM_REVOKE_TIMEOUT_MS);

      expect(await revoking).toMatchObject({ stage: 'revoke', failure: { name: 'TimeoutError' } });
      expect(signal?.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('is never run for a global provider, which a caller cannot revoke', async () => {
    const onRevoke = jest.fn();
    const env = await setUp([provider('billing', { scope: 'global', onRevoke })]);

    await expect(env.accessor.revoke('billing')).rejects.toThrow(CredentialChangeRefusedError);
    await env.accessor.revokeAll();

    expect(onRevoke).not.toHaveBeenCalled();
  });

  it('runs on revoke() and revokeAll() with the credential the source keeps, when the vault keeps none', async () => {
    const revoked: Revoked[] = [];
    const source: CredentialSource = {
      get: async ({ provider: name, scope }) =>
        name === 'crm' && scope === 'user' ? { type: 'bearer', token: CRM_TOKEN } : null,
      delete: async () => undefined,
    };
    const env = await setUp(
      [
        provider('crm', { onRevoke: recording(revoked) }),
        provider('notes', { scope: 'session', onRevoke: recording(revoked) }),
      ],
      source,
    );

    await env.accessor.revoke('crm');
    await env.accessor.revokeAll();

    expect(revoked.map(({ token, context }) => [token, context.reason])).toEqual([
      [CRM_TOKEN, 'revoke'],
      [CRM_TOKEN, 'revoke-all'],
    ]);
  });

  it('runs on revoke() and revokeAll() with an expired credential the source keeps, which may still refresh', async () => {
    const received: Credential[] = [];
    const expired: Credential = {
      type: 'oauth',
      accessToken: CRM_TOKEN,
      tokenType: 'Bearer',
      scopes: [],
      refreshToken: 'crm-placeholder-refresh-token',
      expiresAt: Date.now() - 60_000,
    };
    const source: CredentialSource = {
      get: async ({ provider: name }) => (name === 'crm' ? expired : null),
      delete: async () => undefined,
    };
    const onRevoke = jest.fn(async (credential: Credential) => void received.push(credential));
    const env = await setUp([provider('crm', { onRevoke })], source);

    await env.accessor.revoke('crm');
    await env.accessor.revokeAll();

    expect(received).toEqual([expired, expired]);
  });

  it.each([
    ['revoke()', (env: Awaited<ReturnType<typeof setUp>>) => env.accessor.revoke('crm')],
    ['revokeAll()', (env: Awaited<ReturnType<typeof setUp>>) => env.accessor.revokeAll()],
  ])(
    'refuses %s of a credential only a source without delete() keeps before revoking it upstream',
    async (_call, revoke) => {
      const revoked: Revoked[] = [];
      const source: CredentialSource = {
        get: async ({ provider: name }) => (name === 'crm' ? { type: 'bearer', token: CRM_TOKEN } : null),
      };
      const env = await setUp([provider('crm', { onRevoke: recording(revoked) })], source);

      await expect(revoke(env)).rejects.toThrow(CredentialChangeRefusedError);

      expect(revoked).toEqual([]);
      expect((await env.accessor.get('crm'))?.credential).toEqual({ type: 'bearer', token: CRM_TOKEN });
    },
  );

  it.each([
    ['revoke()', (env: Awaited<ReturnType<typeof setUp>>) => env.accessor.revoke('crm')],
    ['revokeAll()', (env: Awaited<ReturnType<typeof setUp>>) => env.accessor.revokeAll()],
  ])(
    'refuses %s of an expired credential with a refresh token only a source without delete() keeps',
    async (_call, revoke) => {
      const revoked: Revoked[] = [];
      const expired: Credential = {
        type: 'oauth',
        accessToken: CRM_TOKEN,
        refreshToken: 'crm-placeholder-refresh-token',
        tokenType: 'Bearer',
        expiresAt: Date.now() - 1000,
        scopes: [],
      };
      const source: CredentialSource = { get: async ({ provider: name }) => (name === 'crm' ? expired : null) };
      const env = await setUp([provider('crm', { onRevoke: recording(revoked) })], source);

      await expect(revoke(env)).rejects.toThrow('so onRevoke could not revoke it upstream');

      expect(revoked).toEqual([]);
    },
  );

  it('hands onRevoke the very credential a source without deleteIf() gave, a function in it included', async () => {
    const credential: Credential = {
      type: 'custom',
      customType: 'signer',
      data: { key: CRM_TOKEN, sign: () => 'signature' },
    };
    const given: Credential[] = [];
    const deleted: string[] = [];
    const source: CredentialSource = {
      get: async () => credential,
      delete: async ({ provider: name }) => void deleted.push(name),
    };
    const env = await setUp([provider('crm', { onRevoke: async (each) => void given.push(each) })], source);

    await env.accessor.revoke('crm');

    expect(given).toHaveLength(1);
    expect(given[0]).toBe(credential);
    expect(deleted).toEqual(['crm']);
  });

  it('revokes a credential when a source without delete() keeps only an expired one of a provider without onRevoke', async () => {
    const expired: Credential = { type: 'bearer', token: CRM_TOKEN, expiresAt: Date.now() - 1000 };
    const env = await setUp([provider('crm')], { get: async () => expired });
    await env.accessor.set('crm', { type: 'bearer', token: 'crm-placeholder-kept' });

    await env.accessor.revoke('crm');

    expect(await env.accessor.has('crm')).toBe(false);
  });

  it('does not revoke upstream a credential a source without delete() gives only after the check, as it cannot delete it', async () => {
    const revoked: Revoked[] = [];
    let reads = 0;
    const source: CredentialSource = {
      get: async ({ provider: name }) => (name === 'crm' && ++reads > 1 ? { type: 'bearer', token: CRM_TOKEN } : null),
    };
    const env = await setUp([provider('crm', { onRevoke: recording(revoked) })], source);

    await env.accessor.revoke('crm');

    expect(reads).toBe(1);
    expect(revoked).toEqual([]);
  });

  it('revokes upstream a credential the vault keeps when a source without delete() keeps none', async () => {
    const revoked: Revoked[] = [];
    const env = await setUp([provider('crm', { onRevoke: recording(revoked) })], { get: async () => null });
    await env.accessor.set('crm', { type: 'bearer', token: CRM_TOKEN });

    await env.accessor.revoke('crm');

    expect(revoked.map(({ token }) => token)).toEqual([CRM_TOKEN]);
    expect(await env.accessor.has('crm')).toBe(false);
  });

  it('with strictRevoke, deletes no credential it cannot decrypt, so its upstream revocation can be retried', async () => {
    const onRevoke = jest.fn();
    const env = await setUp([provider('crm', { onRevoke, strictRevoke: true }), provider('jira', { onRevoke })]);
    await env.accessor.set('crm', { type: 'bearer', token: CRM_TOKEN });
    await env.accessor.set('jira', { type: 'bearer', token: 'jira-placeholder' });
    const otherKey = new AuthProvidersVault(env.storage, {
      pepper: 'another-vault-secret',
      knownProviders: () => env.registry.getNames(),
      upstreamRevoker: createUpstreamRevoker(env.registry),
    });

    await expect(otherKey.revokeUpstream('alice-session', 'crm', 'user', 'alice', CALLER)).rejects.toMatchObject({
      provider: 'crm',
      stage: 'revoke',
    });
    await expect(otherKey.deleteUser({ sub: 'alice' })).rejects.toBeInstanceOf(CredentialProviderFailedError);

    expect(onRevoke).not.toHaveBeenCalled();
    expect(await env.vault.getCredential('alice-session', 'crm', 'user', 'alice')).toEqual({
      type: 'bearer',
      token: CRM_TOKEN,
    });
    await otherKey.revokeUpstream('alice-session', 'jira', 'user', 'alice', CALLER);
  });

  it('keeps a credential set while the one before it was revoked upstream, and revokes it on the next call', async () => {
    const revoked: Revoked[] = [];
    let replaceOnce = true;
    const env = await setUp([
      provider('crm', {
        onRevoke: async (credential, context) => {
          await recording(revoked)(credential, context);
          if (!replaceOnce) return;
          replaceOnce = false;
          await env.vault.replaceCredential(
            'alice-session',
            'crm',
            { type: 'bearer', token: 'crm-replacement' },
            'user',
            'alice',
            { type: 'set', caller: CALLER },
          );
        },
      }),
    ]);
    await env.accessor.set('crm', { type: 'bearer', token: CRM_TOKEN });

    await expect(env.accessor.revoke('crm')).rejects.toBeInstanceOf(CredentialStorageError);
    expect(await env.vault.getCredential('alice-session', 'crm', 'user', 'alice')).toEqual({
      type: 'bearer',
      token: 'crm-replacement',
    });

    await env.accessor.revoke('crm');
    expect(revoked.map(({ token }) => token)).toEqual([CRM_TOKEN, 'crm-replacement']);
    expect(await env.accessor.has('crm')).toBe(false);
  });
});

describe('a credential source with deleteIf(), which rotates its own credentials', () => {
  const DRIVE_FIRST = 'drive-placeholder-first';
  const DRIVE_ROTATED = 'drive-placeholder-rotated';

  /** A source keeping bearer tokens by provider, deleting one only while it keeps the token expected. */
  function rotatingSource(kept: Map<string, string>, steps: string[] = []): CredentialSource {
    const tokenOf = (credential: Credential | null) => (credential?.type === 'bearer' ? credential.token : undefined);
    return {
      get: async ({ provider: name }) => {
        const token = kept.get(name);
        return token ? { type: 'bearer', token } : null;
      },
      delete: async ({ provider: name }) => {
        steps.push(`source.delete ${name}`);
        kept.delete(name);
      },
      deleteIf: async ({ provider: name }, expected) => {
        steps.push(`source.deleteIf ${name}`);
        if (kept.get(name) !== tokenOf(expected)) return false;
        kept.delete(name);
        return true;
      },
    };
  }

  it('keeps a credential the source rotated in while it was revoked upstream, and revokes it on the next call', async () => {
    const revoked: Revoked[] = [];
    const kept = new Map([['drive', DRIVE_FIRST]]);
    const record = recording(revoked);
    const env = await setUp(
      [
        provider('drive', {
          onRevoke: async (credential, context) => {
            await record(credential, context);
            // The source rotates its credential after FrontMCP read it, before FrontMCP deletes it
            if (kept.get('drive') === DRIVE_FIRST) kept.set('drive', DRIVE_ROTATED);
          },
        }),
      ],
      rotatingSource(kept),
    );

    await expect(env.accessor.revoke('drive')).rejects.toThrow(CredentialStorageError);
    expect(kept.get('drive')).toBe(DRIVE_ROTATED);

    await env.accessor.revoke('drive');

    expect(revoked.map(({ token }) => token)).toEqual([DRIVE_FIRST, DRIVE_ROTATED]);
    expect(kept.has('drive')).toBe(false);
    expect(await env.accessor.has('drive')).toBe(false);
  });

  it("gives onRevoke the source's credential too when it rotated past the vault's copy", async () => {
    const revoked: Revoked[] = [];
    const kept = new Map([['drive', DRIVE_FIRST]]);
    const env = await setUp([provider('drive', { onRevoke: recording(revoked) })], rotatingSource(kept));
    // The vault keeps the credential the source gave; the source rotates it later
    expect(await env.accessor.get('drive')).toMatchObject({ credential: { token: DRIVE_FIRST } });
    kept.set('drive', DRIVE_ROTATED);

    await env.accessor.revoke('drive');

    expect(revoked.map(({ token }) => token)).toEqual([DRIVE_FIRST, DRIVE_ROTATED]);
    expect(kept.has('drive')).toBe(false);
    expect(await env.accessor.has('drive')).toBe(false);
  });

  it('on revokeAll(), keeps only the credential the source rotated in, and deletes the others', async () => {
    const revoked: Revoked[] = [];
    const kept = new Map([
      ['drive', DRIVE_FIRST],
      ['notes', 'notes-placeholder'],
    ]);
    const record = recording(revoked);
    const env = await setUp(
      [
        provider('drive', {
          onRevoke: async (credential, context) => {
            await record(credential, context);
            if (kept.get('drive') === DRIVE_FIRST) kept.set('drive', DRIVE_ROTATED);
          },
        }),
        provider('notes', { onRevoke: record }),
      ],
      rotatingSource(kept),
    );

    await expect(env.accessor.revokeAll()).rejects.toThrow(CredentialStorageError);
    expect([...kept]).toEqual([['drive', DRIVE_ROTATED]]);

    await env.accessor.revokeAll();

    expect(revoked.map(({ token }) => token).sort()).toEqual([DRIVE_FIRST, DRIVE_ROTATED, 'notes-placeholder']);
    expect(kept.size).toBe(0);
  });

  it('keeps a credential the source could not be read for, as onRevoke was never given it', async () => {
    const steps: string[] = [];
    const revoked: Revoked[] = [];
    const kept = new Map([['drive', DRIVE_FIRST]]);
    const source = rotatingSource(kept, steps);
    source.get = async () => {
      throw new Error('source unavailable');
    };
    const env = await setUp([provider('drive', { onRevoke: recording(revoked) })], source);

    await expect(env.accessor.revoke('drive')).rejects.toThrow(CredentialStorageError);

    expect(revoked).toEqual([]);
    expect(steps).toEqual([]);
    expect(kept.get('drive')).toBe(DRIVE_FIRST);
  });

  it('offers every connection to deleteIf() before throwing for the ones the source rotated', async () => {
    const kept = new Map([
      ['mail:work', 'mail-work-placeholder'],
      ['mail:home', 'mail-home-placeholder'],
    ]);
    const nameOf = (name: string, connection?: string) => (connection ? `${name}:${connection}` : name);
    const record = recording([]);
    const source: CredentialSource = {
      get: async ({ provider: name, connection }) => {
        const token = kept.get(nameOf(name, connection));
        return token ? { type: 'bearer', token } : null;
      },
      delete: async () => undefined,
      deleteIf: async ({ provider: name, connection }, expected) => {
        const key = nameOf(name, connection);
        if (kept.get(key) !== (expected?.type === 'bearer' ? expected.token : undefined)) return false;
        kept.delete(key);
        return true;
      },
      listConnections: async () => ['work', 'home'],
    };
    const env = await setUp(
      [
        provider('mail', {
          connections: true,
          onRevoke: async (credential, context) => {
            await record(credential, context);
            if (context.connection === 'work') kept.set('mail:work', 'mail-work-rotated');
          },
        }),
      ],
      source,
    );

    await expect(env.accessor.revokeAll()).rejects.toThrow(/"mail:work"/);

    expect([...kept]).toEqual([['mail:work', 'mail-work-rotated']]);
  });

  it('refuses revokeAll() of a provider with connections when the source has deleteIf() but no listConnections()', async () => {
    const steps: string[] = [];
    const revoked: Revoked[] = [];
    const kept = new Map([['mail', 'mail-placeholder']]);
    const env = await setUp(
      [provider('mail', { connections: true, onRevoke: recording(revoked) })],
      rotatingSource(kept, steps),
    );

    await expect(env.accessor.revokeAll()).rejects.toThrow(CredentialChangeRefusedError);

    expect(revoked).toEqual([]);
    expect(steps).toEqual([]);
    expect(kept.get('mail')).toBe('mail-placeholder');
  });

  it("with strictRevoke, still gives onRevoke the source's credential when the vault's copy fails, and deletes neither", async () => {
    const tried: string[] = [];
    const kept = new Map([['drive', DRIVE_FIRST]]);
    const env = await setUp(
      [
        provider('drive', {
          strictRevoke: true,
          onRevoke: async (credential) => {
            const token = credential.type === 'bearer' ? credential.token : '';
            tried.push(token);
            if (token === DRIVE_FIRST) throw new Error('revocation endpoint refused the vault copy');
          },
        }),
      ],
      rotatingSource(kept),
    );
    await env.accessor.get('drive');
    kept.set('drive', DRIVE_ROTATED);

    await expect(env.accessor.revoke('drive')).rejects.toThrow(CredentialProviderFailedError);

    expect(tried.sort()).toEqual([DRIVE_FIRST, DRIVE_ROTATED].sort());
    expect(kept.get('drive')).toBe(DRIVE_ROTATED);
    expect(await env.accessor.has('drive')).toBe(true);
  });

  it('gives deleteIf() the value onRevoke revoked, though the source changed the object it returned in place', async () => {
    const revoked: Revoked[] = [];
    const record = recording(revoked);
    // The source hands out the object it keeps, and rotates by changing it in place
    let stored: { type: 'bearer'; token: string } | null = { type: 'bearer', token: DRIVE_FIRST };
    const source: CredentialSource = {
      get: async () => stored,
      delete: async () => {
        stored = null;
      },
      deleteIf: async (_request, expected) => {
        if (stored?.token !== (expected?.type === 'bearer' ? expected.token : undefined)) return false;
        stored = null;
        return true;
      },
    };
    const env = await setUp(
      [
        provider('drive', {
          onRevoke: async (credential, context) => {
            await record(credential, context);
            if (stored?.token === DRIVE_FIRST) stored.token = DRIVE_ROTATED;
          },
        }),
      ],
      source,
    );

    await expect(env.accessor.revoke('drive')).rejects.toThrow(CredentialStorageError);
    expect(stored).toEqual({ type: 'bearer', token: DRIVE_ROTATED });

    await env.accessor.revoke('drive');

    expect(revoked.map(({ token }) => token)).toEqual([DRIVE_FIRST, DRIVE_ROTATED]);
    expect(stored).toBeNull();
  });

  it('hands onRevoke a credential holding a function, and deletes it as the source answers', async () => {
    const sign = () => 'signature';
    let stored: Credential | null = { type: 'custom', customType: 'signer', data: { key: DRIVE_FIRST, sign } };
    const given: Credential[] = [];
    const expectedValues: Array<Credential | null> = [];
    const source: CredentialSource = {
      get: async () => stored,
      delete: async () => {
        stored = null;
      },
      deleteIf: async (_request, expected) => {
        expectedValues.push(expected);
        const keyOf = (credential: Credential | null) =>
          credential?.type === 'custom' ? credential.data['key'] : undefined;
        if (keyOf(stored) !== keyOf(expected)) return false;
        stored = null;
        return true;
      },
    };
    const env = await setUp(
      [provider('drive', { onRevoke: async (credential) => void given.push(credential) })],
      source,
    );

    await env.accessor.revoke('drive');

    expect(given).toEqual([{ type: 'custom', customType: 'signer', data: { key: DRIVE_FIRST, sign } }]);
    expect(expectedValues).toEqual(given);
    expect(stored).toBeNull();
  });

  it('keeps a Map in a credential it cannot copy as the source gave it', async () => {
    const signers = new Map([['main', () => 'signature']]);
    let stored: Credential | null = { type: 'custom', customType: 'signer', data: { key: DRIVE_FIRST, signers } };
    const given: Credential[] = [];
    const expectedValues: Array<Credential | null> = [];
    const source: CredentialSource = {
      get: async () => stored,
      delete: async () => {
        stored = null;
      },
      deleteIf: async (_request, expected) => {
        expectedValues.push(expected);
        stored = null;
        return true;
      },
    };
    const env = await setUp(
      [provider('drive', { onRevoke: async (credential) => void given.push(credential) })],
      source,
    );

    await env.accessor.revoke('drive');

    const signersOf = (credential: Credential | null | undefined) =>
      credential?.type === 'custom' ? credential.data['signers'] : undefined;
    expect(signersOf(given[0])).toBe(signers);
    expect(signersOf(expectedValues[0])).toBe(signers);
  });

  it('deletes with delete(), as before, the credential of a provider without onRevoke', async () => {
    const steps: string[] = [];
    const kept = new Map([['jira', 'jira-placeholder']]);
    const env = await setUp([provider('jira')], rotatingSource(kept, steps));

    await env.accessor.revoke('jira');

    expect(steps).toEqual(['source.delete jira']);
    expect(kept.size).toBe(0);
  });
});
