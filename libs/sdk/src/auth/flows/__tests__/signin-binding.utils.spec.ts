import { credentialUserOwner, qualifiedUser, readBrowserSignins } from '@frontmcp/auth';

import type { ServerRequest } from '../../../common';
import type { FrontMcpContext } from '../../../context/frontmcp-context';
import { resolveRequestSub } from '../../credentials/credentials.providers';
import type { LocalPrimaryAuth } from '../../instances/instance.local-primary-auth';
import {
  browserSigninCookie,
  requestOpensConnectPage,
  signedInOwnerOf,
  signinCookiePath,
} from '../signin-binding.utils';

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
    expect(requestOpensConnectPage(browser, true, 'alice', SECRET)).toBe(true);
    expect(requestOpensConnectPage(browser, true, 'carol', SECRET)).toBe(false);
  });

  it('names a user of a tenant with their tenant, so a link for the same subject in another tenant stays closed', () => {
    const tenantA = qualifiedUser('123', 'aXNz.YQ:123');
    const tenantB = qualifiedUser('123', 'aXNz.Yg:123');
    const cookie = browserSigninCookie(requestWith({ host: 'localhost' }), tenantA, SECRET, '/oauth');
    const browser = requestWith({ host: 'localhost', cookie: `frontmcp_browser=${cookie.value}` });

    expect(requestOpensConnectPage(browser, true, tenantA, SECRET)).toBe(true);
    expect(requestOpensConnectPage(browser, true, tenantB, SECRET)).toBe(false);
    expect(requestOpensConnectPage(browser, true, '123', SECRET)).toBe(false);
    expect(requestOpensConnectPage(browser, false, tenantB, SECRET)).toBe(true);
  });
});

describe('signedInOwnerOf', () => {
  const ISSUER = 'https://auth.example.com';
  const RESOURCE = 'https://mcp.example.com/mcp';
  const OWN_ISSUER = 'https://idp.example.com';
  const PARTNER_ISSUER = 'https://partner.example.com';
  const localAuth = (tenant: unknown, issuerTenants?: Record<string, string[]>) =>
    ({
      options: { tenant, issuerTenants },
      issuerFor: () => ISSUER,
      accessTokenClaims: (user: { sub: string }, scopes: string[]) => ({ sub: user.sub, scope: scopes.join(' ') }),
      otherSubjectIssuer: (subjectIssuer?: string) => (subjectIssuer === OWN_ISSUER ? undefined : subjectIssuer),
    }) as unknown as Pick<LocalPrimaryAuth, 'options' | 'issuerFor' | 'accessTokenClaims' | 'otherSubjectIssuer'>;

  it('reads the tenant from the audience the token will name, as session verification does', () => {
    const owner = signedInOwnerOf(localAuth('aud'), requestWith({ host: 'localhost' }), { sub: 'alice' }, [], {
      audience: RESOURCE,
    });

    expect(owner).toEqual(credentialUserOwner({ sub: 'alice', issuer: ISSUER, tenantId: RESOURCE }));
  });

  it('names the bare subject without auth.tenant', () => {
    expect(signedInOwnerOf(localAuth(undefined), requestWith({}), { sub: 'alice' }, [], { audience: RESOURCE })).toBe(
      'alice',
    );
  });

  it('names a user of another issuer with that issuer, and a user of the own issuer by the subject alone', () => {
    const partnerUser = { sub: 'alice', subjectIssuer: PARTNER_ISSUER };
    const ownUser = { sub: 'alice', subjectIssuer: OWN_ISSUER };

    expect(signedInOwnerOf(localAuth(undefined), requestWith({}), partnerUser, [])).toEqual(
      credentialUserOwner({ sub: 'alice', principalIssuer: PARTNER_ISSUER }),
    );
    expect(signedInOwnerOf(localAuth(undefined), requestWith({}), ownUser, [])).toBe('alice');
    const listing = localAuth('aud', { [PARTNER_ISSUER]: [RESOURCE] });
    expect(signedInOwnerOf(listing, requestWith({}), partnerUser, [], { audience: RESOURCE })).toEqual(
      credentialUserOwner({
        sub: 'alice',
        issuer: PARTNER_ISSUER,
        tenantId: RESOURCE,
        principalIssuer: PARTNER_ISSUER,
      }),
    );
  });

  it('names a user of another issuer as their requests do, in a tenant listed for the issuer and in another', () => {
    const extra = { user: { sub: 'alice', iss: ISSUER }, principalIssuer: PARTNER_ISSUER };
    const requestIn = (tenant?: string) =>
      ({ authInfo: { extra: { ...extra, tenant } } }) as unknown as FrontMcpContext;
    const ownerWith = (issuerTenants: Record<string, string[]>) =>
      signedInOwnerOf(
        localAuth('aud', issuerTenants),
        requestWith({}),
        { sub: 'alice', subjectIssuer: PARTNER_ISSUER },
        [],
        { audience: RESOURCE },
      );

    expect(ownerWith({ [PARTNER_ISSUER]: [RESOURCE] })).toEqual(resolveRequestSub(requestIn(RESOURCE)));
    expect(ownerWith({ [PARTNER_ISSUER]: [] })).toEqual(resolveRequestSub(requestIn()));
  });

  it('names a user whose token has no tenant as request-time reads do, under the scope user-store issuer', () => {
    const USER_STORE_ISSUER = 'https://auth.example.com/apps/crm';
    const withUserStore = { ...localAuth('org_id'), userStoreIssuer: USER_STORE_ISSUER };
    const request = { authInfo: { extra: { user: { sub: 'alice', iss: ISSUER } } } } as unknown as FrontMcpContext;

    const owner = signedInOwnerOf(withUserStore, requestWith({}), { sub: 'alice' }, []);

    expect(owner).toEqual(resolveRequestSub(request, USER_STORE_ISSUER));
    expect(owner).toEqual(credentialUserOwner({ sub: 'alice', principalIssuer: USER_STORE_ISSUER }));
  });
});
