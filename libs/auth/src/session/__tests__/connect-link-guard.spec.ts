import { MemoryStorageAdapter, type StorageAdapter } from '@frontmcp/utils';

import {
  confirmationCodeMatches,
  CONNECT_LINK_MAX_ATTEMPTS,
  connectConfirmationCode,
  ConnectLinkGuard,
  storageConnectLinkClaims,
} from '../connect-link-guard';

describe('ConnectLinkGuard', () => {
  let adapter: MemoryStorageAdapter;
  let guard: ConnectLinkGuard;
  const link = (exp = Date.now() + 60_000) => ({ jti: 'link-1', exp });

  beforeEach(async () => {
    adapter = new MemoryStorageAdapter();
    await adapter.connect();
    guard = new ConnectLinkGuard(storageConnectLinkClaims(adapter), 'test-connect');
  });

  afterEach(() => adapter.disconnect());

  it('admits a link until it is redeemed, then refuses it as used', async () => {
    const live = link();

    const admitted = await guard.admit(live);
    const redeemed = await guard.redeem(live);

    expect({ admitted, redeemed, after: await guard.admit(live), again: await guard.redeem(live) }).toEqual({
      admitted: undefined,
      redeemed: undefined,
      after: 'used',
      again: 'used',
    });
  });

  it(`admits ${CONNECT_LINK_MAX_ATTEMPTS} values of a link, then refuses it as exhausted`, async () => {
    const live = link();
    const answers: Array<string | undefined> = [];
    for (let attempt = 0; attempt <= CONNECT_LINK_MAX_ATTEMPTS; attempt++) answers.push(await guard.admit(live));

    expect(answers).toEqual([...Array(CONNECT_LINK_MAX_ATTEMPTS).fill(undefined), 'exhausted']);
  });

  it('refuses a link that expired, also when it expired after it was admitted', async () => {
    const expiring = link(Date.now() + 20);
    const admitted = await guard.admit(expiring);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect({ admitted, redeemed: await guard.redeem(expiring), admit: await guard.admit(expiring) }).toEqual({
      admitted: undefined,
      redeemed: 'expired',
      admit: 'expired',
    });
  });

  it('refuses a redemption whose claim lands after the link expired, and keeps the claim', async () => {
    const expiring = link(Date.now() + 20);
    const slowClaims = storageConnectLinkClaims(adapter);
    const slowGuard = new ConnectLinkGuard(
      {
        isClaimed: (key) => slowClaims.isClaimed(key),
        claimOnce: async (key, ttlMs) => {
          const claimed = await slowClaims.claimOnce(key, ttlMs);
          await new Promise((resolve) => setTimeout(resolve, 30));
          return claimed;
        },
      },
      'test-connect',
    );

    expect(await slowGuard.redeem(expiring)).toBe('expired');
    expect(await slowClaims.isClaimed('test-connect-link:link-1')).toBe(true);
  });

  it('lets one of two concurrent redemptions through', async () => {
    const live = link();

    const answers = await Promise.all([guard.redeem(live), guard.redeem(live)]);

    expect(answers.sort()).toEqual(['used', undefined]);
  });

  it('refuses a link whose store fails, and reports the error', async () => {
    const errors: unknown[] = [];
    const failing = {
      get: jest.fn().mockRejectedValue(new Error('store down')),
      set: jest.fn().mockRejectedValue(new Error('store down')),
    } as unknown as StorageAdapter;
    const failingGuard = new ConnectLinkGuard(
      storageConnectLinkClaims(failing, (error) => errors.push(error)),
      'test-connect',
    );

    expect({ admit: await failingGuard.admit(link()), redeem: await failingGuard.redeem(link()) }).toEqual({
      admit: 'used',
      redeem: 'used',
    });
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe('the confirmation code of a connect link', () => {
  const secret = 'confirmation-secret-32-bytes-minimum';

  it('is eight base32 characters in two groups, the same for the same link and secret', () => {
    const code = connectConfirmationCode(secret, 'link-1');

    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(connectConfirmationCode(secret, 'link-1')).toBe(code);
  });

  it('differs from link to link and from secret to secret', () => {
    const code = connectConfirmationCode(secret, 'link-1');

    expect(connectConfirmationCode(secret, 'link-2')).not.toBe(code);
    expect(connectConfirmationCode(`${secret}-other`, 'link-1')).not.toBe(code);
  });

  it('matches what the user types, whatever the case, spaces and dashes', () => {
    const code = connectConfirmationCode(secret, 'link-1');
    const typed = ` ${code.replace('-', ' ').toLowerCase()} `;

    expect(confirmationCodeMatches(secret, 'link-1', code)).toBe(true);
    expect(confirmationCodeMatches(secret, 'link-1', typed)).toBe(true);
  });

  it("doesn't match another link's code, an empty one, or a part of it", () => {
    const code = connectConfirmationCode(secret, 'link-1');

    expect(confirmationCodeMatches(secret, 'link-1', connectConfirmationCode(secret, 'link-2'))).toBe(false);
    expect(confirmationCodeMatches(secret, 'link-1', '')).toBe(false);
    expect(confirmationCodeMatches(secret, 'link-1', code.slice(0, 4))).toBe(false);
  });
});
