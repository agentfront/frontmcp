import { readBrowserSignins } from '@frontmcp/auth';

import type { ServerRequest } from '../../../common';
import { browserSigninCookie, requestSignedInAs, signinCookiePath } from '../signin-binding.utils';

const SECRET = 'browser-signin-secret-32-bytes-min';

function requestWith(headers: Record<string, string>): ServerRequest {
  return {
    method: 'GET',
    url: '/oauth/callback',
    path: '/oauth/callback',
    query: {},
    headers,
  } as unknown as ServerRequest;
}

describe('signinCookiePath', () => {
  it('scopes the cookie to /oauth when the OAuth URLs have no prefix', () => {
    expect(signinCookiePath('http://localhost:3001', '')).toBe('/oauth');
    expect(signinCookiePath('https://mcp.example.com/', '/')).toBe('/oauth');
  });

  it('uses / when the issuer or the scope carries a path, which the provider callback URL includes', () => {
    expect(signinCookiePath('http://localhost:3001/mcp', '/mcp')).toBe('/');
    expect(signinCookiePath('https://mcp.example.com', '/billing')).toBe('/');
    expect(signinCookiePath('https://mcp.example.com/auth', '')).toBe('/');
  });

  it('uses / for an issuer it cannot parse', () => {
    expect(signinCookiePath('', '')).toBe('/');
  });
});

describe('browserSigninCookie (#1694)', () => {
  it('is an HttpOnly, SameSite=Lax cookie on the sign-in cookie path over http', () => {
    const cookie = browserSigninCookie(requestWith({ host: 'localhost:3001' }), 'alice', SECRET, '/oauth');

    expect(cookie).toEqual(
      expect.objectContaining({ name: 'frontmcp_browser', path: '/oauth', httpOnly: true, sameSite: 'lax' }),
    );
    expect(cookie.secure).toBe(false);
  });

  it('is the __Host- cookie on / over https', () => {
    const cookie = browserSigninCookie(
      requestWith({ host: 'mcp.example.com', 'x-forwarded-proto': 'https' }),
      'alice',
      SECRET,
      '/oauth',
    );

    expect(cookie).toEqual(expect.objectContaining({ name: '__Host-frontmcp_browser', path: '/', secure: true }));
  });

  it('keeps the users who signed in earlier in the same browser', () => {
    const first = browserSigninCookie(requestWith({ host: 'localhost' }), 'alice', SECRET, '/oauth');
    const second = browserSigninCookie(
      requestWith({ host: 'localhost', cookie: `frontmcp_browser=${first.value}` }),
      'bob',
      SECRET,
      '/oauth',
    );
    const browser = requestWith({ host: 'localhost', cookie: `frontmcp_browser=${second.value}` });

    expect(readBrowserSignins(`frontmcp_browser=${second.value}`, SECRET).map((user) => user.sub)).toEqual([
      'bob',
      'alice',
    ]);
    expect(requestSignedInAs(browser, 'alice', SECRET)).toBe(true);
    expect(requestSignedInAs(browser, 'carol', SECRET)).toBe(false);
  });
});
