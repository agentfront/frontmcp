import { signData } from '@frontmcp/utils';

import {
  BROWSER_SIGNIN_MAX_AGE_SECONDS,
  BROWSER_SIGNIN_MAX_USERS,
  browserSignedInAs,
  browserSigninCookieName,
  browserSigninCookieValue,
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
});
