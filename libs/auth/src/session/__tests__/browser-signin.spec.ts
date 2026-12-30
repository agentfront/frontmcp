import { signData } from '@frontmcp/utils';

import { issuerTenantSubjectKey } from '../../utils/issuer-subject-key';
import { qualifiedUser } from '../../utils/user-store-owner';
import {
  BROWSER_SIGNIN_COOKIE_MAX_BYTES,
  BROWSER_SIGNIN_MAX_AGE_SECONDS,
  BROWSER_SIGNIN_MAX_USERS,
  browserSignedInAs,
  browserSigninCookieName,
  browserSigninCookieValue,
  connectPageOpensIn,
  readBrowserSignins,
} from '../browser-signin';

const SECRET = 'browser-signin-secret-32-bytes-min';

function cookieHeader(value: string, secure = false): string {
  return `other=1; ${browserSigninCookieName({ secure })}=${value}`;
}

describe('the browser sign-in cookie', () => {
  it('names the user who signed in, for 30 days', () => {
    const now = Date.now();
    const value = browserSigninCookieValue([], 'alice', SECRET, now);

    expect(readBrowserSignins(cookieHeader(value), SECRET, {}, now)).toEqual([
      { sub: 'alice', exp: now + BROWSER_SIGNIN_MAX_AGE_SECONDS * 1000 },
    ]);
    expect(browserSignedInAs(cookieHeader(value), 'alice', SECRET)).toBe(true);
    expect(browserSignedInAs(cookieHeader(value), 'bob', SECRET)).toBe(false);
  });

  it('keeps the earlier sign-ins of the browser, the latest first, at most five', () => {
    let users = readBrowserSignins(undefined, SECRET);
    for (const sub of ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u2']) {
      users = readBrowserSignins(cookieHeader(browserSigninCookieValue(users, sub, SECRET)), SECRET);
    }

    expect(users.map((user) => user.sub)).toEqual(['u2', 'u6', 'u5', 'u4', 'u3']);
    expect(users).toHaveLength(BROWSER_SIGNIN_MAX_USERS);
  });

  it('counts a sign-in at each server it was at', () => {
    const atDesk = browserSigninCookieValue([], 'alice', SECRET, undefined, 'desk');
    const atBoth = browserSigninCookieValue(
      readBrowserSignins(cookieHeader(atDesk), SECRET),
      'alice',
      SECRET,
      undefined,
      'support',
    );

    expect(browserSignedInAs(cookieHeader(atDesk), 'alice', SECRET, { serverName: 'desk' })).toBe(true);
    expect(browserSignedInAs(cookieHeader(atBoth), 'alice', SECRET, { serverName: 'desk' })).toBe(true);
    expect(browserSignedInAs(cookieHeader(atBoth), 'alice', SECRET, { serverName: 'support' })).toBe(true);
  });

  it('stops counting a sign-in once it expires', () => {
    const value = browserSigninCookieValue([], 'alice', SECRET, 0);

    expect(readBrowserSignins(cookieHeader(value), SECRET, {}, BROWSER_SIGNIN_MAX_AGE_SECONDS * 1000)).toEqual([]);
  });

  it('names nobody when another secret signed it, it was changed, or it is another payload', () => {
    const value = browserSigninCookieValue([], 'alice', SECRET);
    const changed = `${value.slice(0, -4)}AAAA`;
    const otherPayload = Buffer.from(
      signData({ kind: 'credential-resume', users: [{ sub: 'alice', exp: Date.now() + 60_000 }] }, { secret: SECRET }),
    ).toString('base64url');

    expect(browserSignedInAs(cookieHeader(value), 'alice', 'another-secret-32-bytes-minimum')).toBe(false);
    expect(browserSignedInAs(cookieHeader(changed), 'alice', SECRET)).toBe(false);
    expect(browserSignedInAs(cookieHeader(otherPayload), 'alice', SECRET)).toBe(false);
    expect(browserSignedInAs(cookieHeader('not-base64url!'), 'alice', SECRET)).toBe(false);
  });

  it('counts over https only under its __Host- name', () => {
    const value = browserSigninCookieValue([], 'alice', SECRET);

    expect(browserSigninCookieName({ secure: true })).toBe('__Host-frontmcp_browser');
    expect(browserSignedInAs(cookieHeader(value, true), 'alice', SECRET, { secure: true })).toBe(true);
    expect(browserSignedInAs(cookieHeader(value, false), 'alice', SECRET, { secure: true })).toBe(false);
  });

  it('names a user of a tenant together with their tenant, apart from the same subject in another tenant', () => {
    const tenantA = qualifiedUser('123', 'aXNz.YQ:123');
    const tenantB = qualifiedUser('123', 'aXNz.Yg:123');
    const value = browserSigninCookieValue([], tenantA, SECRET);

    expect(browserSignedInAs(cookieHeader(value), tenantA, SECRET)).toBe(true);
    expect(browserSignedInAs(cookieHeader(value), tenantB, SECRET)).toBe(false);
    expect(browserSignedInAs(cookieHeader(value), '123', SECRET)).toBe(false);
    expect(browserSignedInAs(cookieHeader(browserSigninCookieValue([], '123', SECRET)), tenantA, SECRET)).toBe(false);
  });

  it('keeps the same subject in two tenants as two sign-ins', () => {
    const tenantA = qualifiedUser('123', 'aXNz.YQ:123');
    const tenantB = qualifiedUser('123', 'aXNz.Yg:123');
    const first = readBrowserSignins(cookieHeader(browserSigninCookieValue([], tenantA, SECRET)), SECRET);
    const value = browserSigninCookieValue(first, tenantB, SECRET);

    expect(browserSignedInAs(cookieHeader(value), tenantA, SECRET)).toBe(true);
    expect(browserSignedInAs(cookieHeader(value), tenantB, SECRET)).toBe(true);
  });

  it('drops the oldest sign-ins until the secure cookie fits a browser, keeping the latest user', () => {
    const issuer = `https://${'i'.repeat(72)}.example`;
    const tenantUser = (n: number) => {
      const sub = `${n}${'s'.repeat(254)}`;
      return qualifiedUser(sub, issuerTenantSubjectKey(issuer, `${n}`.padEnd(36, 't'), sub));
    };
    let users = readBrowserSignins(undefined, SECRET);
    let value = '';
    for (const n of [1, 2, 3, 4, 5]) {
      value = browserSigninCookieValue(users, tenantUser(n), SECRET);
      users = readBrowserSignins(cookieHeader(value, true), SECRET, { secure: true });
    }

    expect(browserSigninCookieName({ secure: true }).length + value.length).toBeLessThanOrEqual(
      BROWSER_SIGNIN_COOKIE_MAX_BYTES,
    );
    expect(browserSignedInAs(cookieHeader(value, true), tenantUser(5), SECRET, { secure: true })).toBe(true);
    expect(users[0]?.sub).toBe(tenantUser(5).sub);
    expect(users.length).toBeLessThan(BROWSER_SIGNIN_MAX_USERS);
  });
});

describe('connectPageOpensIn', () => {
  const tenantA = qualifiedUser('123', 'aXNz.YQ:123');
  const tenantB = qualifiedUser('123', 'aXNz.Yg:123');
  const signedInA = cookieHeader(browserSigninCookieValue([], tenantA, SECRET));

  it('opens anywhere when the server binds no link to a browser', () => {
    expect(connectPageOpensIn({ bound: false, owner: tenantB, cookieHeader: undefined, secret: SECRET })).toBe(true);
  });

  it('opens a bound link only in a browser signed in as its owner', () => {
    expect(connectPageOpensIn({ bound: true, owner: tenantA, cookieHeader: signedInA, secret: SECRET })).toBe(true);
    expect(connectPageOpensIn({ bound: true, owner: tenantB, cookieHeader: signedInA, secret: SECRET })).toBe(false);
    expect(connectPageOpensIn({ bound: true, owner: undefined, cookieHeader: signedInA, secret: SECRET })).toBe(false);
    expect(connectPageOpensIn({ bound: true, owner: tenantA, cookieHeader: signedInA, secret: '' })).toBe(false);
  });
});
