/**
 * How long the grant of one sign-in lasts: each refresh token lives for 30 days, and none of them after the grant
 * ends, 90 days after it started. The three stores rotate a refresh token within the grant it belongs to, and keep when
 * its user signed in, where that is known.
 */
import { MemoryStorageAdapter } from '@frontmcp/utils';

import {
  InMemoryAuthorizationStore,
  RedisAuthorizationStore,
  REFRESH_TOKEN_TTL_MS,
  type AuthorizationStore,
  type CreateRefreshTokenRecordParams,
} from '../authorization.store';
import { GRANT_MAX_AGE_MS, grantEndsAt, grantHasEnded, grantTimesOf } from '../grant-times';
import { StorageAuthorizationStore } from '../storage-authorization.store';

const DAY = 24 * 60 * 60 * 1000;
const GRANT: CreateRefreshTokenRecordParams = { clientId: 'client-1', userSub: 'user-1', scopes: ['openid'] };

/** A Redis stand-in whose `eval` runs the compare-and-delete script against a map. */
function mapRedis() {
  const values = new Map<string, string>();
  return {
    get: async (key: string) => values.get(key) ?? null,
    set: async (key: string, value: string) => {
      values.set(key, value);
      return 'OK';
    },
    del: async (key: string) => Number(values.delete(key)),
    eval: async (_script: string, _keyCount: number, key: string, expected: string) =>
      values.get(key) === expected ? Number(values.delete(key)) : 0,
  };
}

const stores: Array<[string, () => Promise<AuthorizationStore>]> = [
  ['InMemoryAuthorizationStore', async () => new InMemoryAuthorizationStore()],
  ['RedisAuthorizationStore', async () => new RedisAuthorizationStore(mapRedis())],
  [
    'StorageAuthorizationStore',
    async () => {
      const adapter = new MemoryStorageAdapter();
      await adapter.connect();
      return new StorageAuthorizationStore(adapter);
    },
  ],
];

describe.each(stores)('the grant of a sign-in on %s', (_name, createStore) => {
  let store: AuthorizationStore;
  let now: number;
  let clock: jest.SpyInstance;

  beforeEach(async () => {
    now = Date.now();
    clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    store = await createStore();
  });

  afterEach(() => clock.mockRestore());

  it('starts now, at a sign-in of an unknown time, for a record that names no times, and never later than now', () => {
    const later = { startedAt: now + DAY, signedInAt: now + DAY };
    const code = store.createCodeRecord({
      ...GRANT,
      redirectUri: 'https://example.com/cb',
      pkce: { challenge: 'c'.repeat(43), method: 'S256' },
      grantTimes: later,
    });
    const token = store.createRefreshTokenRecord({ ...GRANT, grantTimes: later });

    expect(code.grantTimes).toEqual({ startedAt: now, signedInAt: now });
    expect(token.grantTimes).toEqual({ startedAt: now, signedInAt: now });
    const unnamed = store.createRefreshTokenRecord(GRANT);
    expect(unnamed.grantTimes).toEqual({ startedAt: now });
    expect(unnamed.expiresAt).toBe(now + REFRESH_TOKEN_TTL_MS);
  });

  it('gives a refresh token issued near the end only the time that is left', () => {
    const startedAt = now - (GRANT_MAX_AGE_MS - 5 * DAY);

    const token = store.createRefreshTokenRecord({ ...GRANT, grantTimes: { startedAt } });

    expect(token.expiresAt).toBe(now + 5 * DAY);
    expect(token.expiresAt).toBe(grantEndsAt(startedAt));
  });

  it('counts its end from its start, not from the earlier time its user signed in', () => {
    const grantTimes = { startedAt: now, signedInAt: now - 80 * DAY };

    expect(store.createRefreshTokenRecord({ ...GRANT, grantTimes })).toMatchObject({
      grantTimes,
      expiresAt: now + REFRESH_TOKEN_TTL_MS,
    });
  });

  it('keeps its times over each rotation', async () => {
    const grantTimes = { startedAt: now, signedInAt: now - DAY };
    let current = store.createRefreshTokenRecord({ ...GRANT, grantTimes });
    await store.storeRefreshToken(current);

    const expiries: number[] = [];
    for (let round = 0; round < 3; round++) {
      now += 25 * DAY;
      const next = store.createRefreshTokenRecord(GRANT);
      await store.rotateRefreshToken(current.token, next);
      const stored = await store.getRefreshToken(next.token);
      expect(stored?.grantTimes).toEqual(grantTimes);
      expiries.push(((stored?.expiresAt ?? 0) - grantTimes.startedAt) / DAY);
      current = next;
    }

    expect(expiries).toEqual([55, 80, 90]);
  });

  it('counts a refresh token stored without times from when it was issued, and names no sign-in for it', async () => {
    const { grantTimes: _, ...earlier } = store.createRefreshTokenRecord(GRANT);
    await store.storeRefreshToken(earlier);
    const issuedAt = now;
    now += 10 * DAY;

    const next = store.createRefreshTokenRecord(GRANT);
    await store.rotateRefreshToken(earlier.token, next);

    expect(grantTimesOf(earlier)).toEqual({ startedAt: issuedAt });
    expect((await store.getRefreshToken(next.token))?.grantTimes).toEqual({ startedAt: issuedAt });
  });
});

describe('grantHasEnded', () => {
  it('is true from the end of the grant on, whenever its user signed in', () => {
    const startedAt = Date.now();
    const grantTimes = { startedAt, signedInAt: startedAt - DAY };
    const clock = jest.spyOn(Date, 'now');

    const endedAt = (now: number) => {
      clock.mockReturnValue(now);
      return grantHasEnded(grantTimes);
    };
    const answers = [startedAt, grantEndsAt(startedAt) - 1, grantEndsAt(startedAt)].map(endedAt);
    clock.mockRestore();

    expect(answers).toEqual([false, false, true]);
  });
});
