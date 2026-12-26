/**
 * A credential change invalidates the caller's entries, and fails closed (#1631): until the store renews the caller's
 * generation, their calls neither read nor store cache entries, and each one tries the renewal again.
 */
import type { CredentialChangeEvent, FrontMcpLogger } from '@frontmcp/sdk';

import { CredentialChangeInvalidation } from '../cache.credential-changes';
import { callerGenerationKey, identitiesOfUser } from '../cache.keys';
import type { CacheStoreInterface } from '../cache.types';

const revokedForAlice: CredentialChangeEvent = {
  type: 'revoked',
  providers: ['crm'],
  caller: { user: { sub: 'alice' } },
  at: Date.now(),
};

/** A store with the required methods of the contract only: no generations. */
const contractOnlyStore = (): CacheStoreInterface => ({
  setValue: async () => undefined,
  getValue: async () => undefined,
  delete: async () => undefined,
  exists: async () => false,
  close: async () => undefined,
});

function invalidationOn(store: CacheStoreInterface) {
  const logger = { warn: jest.fn() } as unknown as FrontMcpLogger & { warn: jest.Mock };
  return {
    invalidation: new CredentialChangeInvalidation(
      store,
      () => undefined,
      () => 300,
      logger,
    ),
    logger,
  };
}

describe('CredentialChangeInvalidation', () => {
  it("renews the caller's generation and keeps the cache open to them", async () => {
    const renewGenerations = jest.fn(async () => undefined);
    const { invalidation } = invalidationOn({ ...contractOnlyStore(), renewGenerations });

    await invalidation.onChange(revokedForAlice);

    expect(renewGenerations).toHaveBeenCalledWith([expect.any(String), expect.any(String)], 300);
    expect(await invalidation.allows('client:alice')).toBe(true);
  });

  it("renews the generation of the session a change names, beside the user's", async () => {
    const renewGenerations = jest.fn(async () => undefined);
    const { invalidation } = invalidationOn({ ...contractOnlyStore(), renewGenerations });

    await invalidation.onChange({ ...revokedForAlice, caller: { ...revokedForAlice.caller, sessionId: 'session-1' } });

    expect(renewGenerations).toHaveBeenCalledWith(
      expect.arrayContaining([...identitiesOfUser({ sub: 'alice' }), 'session:session-1'].map(callerGenerationKey)),
      300,
    );
  });

  it('closes the cache to the caller on a store that keeps no generations, and only to them', async () => {
    const { invalidation, logger } = invalidationOn(contractOnlyStore());

    await invalidation.onChange(revokedForAlice);

    expect({
      alice: await invalidation.allows('client:alice'),
      aliceAsUser: await invalidation.allows('user:alice'),
      bob: await invalidation.allows('client:bob'),
      shared: await invalidation.allows(),
    }).toEqual({ alice: false, aliceAsUser: false, bob: true, shared: true });
    expect(logger.warn).toHaveBeenCalled();
  });

  it("tries a failed renewal again on the caller's next call, and opens the cache once it succeeds", async () => {
    const renewGenerations = jest
      .fn<Promise<void>, [readonly string[], number | undefined]>()
      .mockRejectedValueOnce(new Error('store unavailable'))
      .mockResolvedValue(undefined);
    const { invalidation } = invalidationOn({ ...contractOnlyStore(), renewGenerations });

    await invalidation.onChange(revokedForAlice);
    const afterRetry = await invalidation.allows('client:alice');

    expect({ afterRetry, renewals: renewGenerations.mock.calls.length }).toEqual({ afterRetry: true, renewals: 2 });
    expect(await invalidation.allows('client:alice')).toBe(true);
  });
});

describe('CredentialChangeInvalidation while the store takes no renewal', () => {
  afterEach(() => jest.restoreAllMocks());

  it("lets one of the caller's calls try, then pauses, and warns once", async () => {
    const renewGenerations = jest.fn().mockRejectedValue(new Error('store unavailable'));
    const { invalidation, logger } = invalidationOn({ ...contractOnlyStore(), renewGenerations });
    await invalidation.onChange(revokedForAlice);
    renewGenerations.mockClear();

    const together = await Promise.all([1, 2, 3].map(() => invalidation.allows('client:alice')));
    const later = await invalidation.allows('client:alice');

    expect([...together, later]).toEqual([false, false, false, false]);
    expect(renewGenerations).toHaveBeenCalledTimes(1);

    const now = Date.now.bind(Date);
    jest.spyOn(Date, 'now').mockImplementation(() => now() + 5_000);
    expect(await invalidation.allows('client:alice')).toBe(false);
    expect(renewGenerations).toHaveBeenCalledTimes(2);
    renewGenerations.mockResolvedValue(undefined);
    expect(await invalidation.allows('client:alice')).toBe(false);
    jest.spyOn(Date, 'now').mockImplementation(() => now() + 10_000);
    expect(await invalidation.allows('client:alice')).toBe(true);
    expect(logger.warn.mock.calls).toEqual([
      [expect.stringContaining('whose authProviders credentials changed'), { error: 'store unavailable' }],
    ]);
  });
});

describe('CredentialChangeInvalidation with changes that overlap', () => {
  it('keeps a later change pending when an earlier renewal succeeds after it', async () => {
    let finishFirst: () => void = () => undefined;
    const renewGenerations = jest
      .fn<Promise<void>, [readonly string[], number | undefined]>()
      .mockImplementationOnce(() => new Promise<void>((resolve) => (finishFirst = resolve)))
      .mockRejectedValueOnce(new Error('store unavailable'))
      .mockResolvedValue(undefined);
    const { invalidation } = invalidationOn({ ...contractOnlyStore(), renewGenerations });

    const first = invalidation.onChange(revokedForAlice);
    await invalidation.onChange({ ...revokedForAlice, type: 'set' });
    finishFirst();
    await first;
    const allowed = await invalidation.allows('client:alice');

    expect({ allowed, renewals: renewGenerations.mock.calls.length }).toEqual({ allowed: true, renewals: 3 });
  });

  it("opens the cache to a caller whose own generation is renewed while another caller's waits again", async () => {
    let finishRenewal: () => void = () => undefined;
    const unavailable = new Error('store unavailable');
    const renewGenerations = jest
      .fn<Promise<void>, [readonly string[], number | undefined]>()
      .mockRejectedValueOnce(unavailable)
      .mockRejectedValueOnce(unavailable)
      .mockImplementationOnce(() => new Promise<void>((resolve) => (finishRenewal = resolve)))
      .mockRejectedValue(unavailable);
    const { invalidation } = invalidationOn({ ...contractOnlyStore(), renewGenerations });
    const revokedForBob = { ...revokedForAlice, caller: { user: { sub: 'bob' } } };
    await invalidation.onChange(revokedForAlice);
    await invalidation.onChange(revokedForBob);

    const allowed = invalidation.allows('client:alice');
    await invalidation.onChange(revokedForBob);
    finishRenewal();

    expect({ alice: await allowed, bob: await invalidation.allows('client:bob') }).toEqual({ alice: true, bob: false });
  });
});

describe('identitiesOfUser', () => {
  it('names a user of an additional issuer by that issuer, given as issuer or as principalIssuer', () => {
    const additional = 'https://b.example.com';

    expect(identitiesOfUser({ sub: 'alice', principalIssuer: additional })).toEqual(
      identitiesOfUser({ sub: 'alice', issuer: additional }),
    );
    expect(identitiesOfUser({ sub: 'alice', principalIssuer: additional })).not.toEqual(
      identitiesOfUser({ sub: 'alice' }),
    );
  });

  it('names one user for an issuer with a trailing slash and without one', () => {
    const issuer = 'https://b.example.com';

    for (const tenantId of [undefined, 'acme']) {
      expect(identitiesOfUser({ sub: 'alice', issuer: `${issuer}/`, tenantId })).toEqual(
        identitiesOfUser({ sub: 'alice', issuer, tenantId }),
      );
    }
  });
});
