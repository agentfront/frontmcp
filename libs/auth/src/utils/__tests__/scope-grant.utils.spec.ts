import { advertisedScopes, DEFAULT_ALLOWED_SCOPES, grantScopes, scopesStillGranted } from '../scope-grant.utils';

describe('grantScopes', () => {
  it('grants only the standard OpenID scopes when nothing is configured', () => {
    expect(grantScopes(['openid', 'admin', 'email', 'tickets:write'], undefined)).toEqual(['openid', 'email']);
    expect(DEFAULT_ALLOWED_SCOPES).toEqual(['openid', 'profile', 'email', 'offline_access']);
  });

  it('grants exact matches and `*` globs from the allowlist, in request order', () => {
    expect(
      grantScopes(['reports:read', 'tickets:read', 'admin', 'tickets:write'], ['tickets:*', 'reports:read']),
    ).toEqual(['reports:read', 'tickets:read', 'tickets:write']);
  });

  it('drops duplicates and empty entries', () => {
    expect(grantScopes(['openid', '', 'openid'], undefined)).toEqual(['openid']);
  });

  it('grants nothing with an empty allowlist', () => {
    expect(grantScopes(['openid'], [])).toEqual([]);
  });

  it('does not let a glob cross into a longer name it was not written for', () => {
    expect(grantScopes(['tickets', 'ticketsadmin'], ['tickets'])).toEqual(['tickets']);
  });
});

describe('scopesStillGranted', () => {
  it('keeps the scopes that the allowlist and the client both still have', () => {
    const granted = ['openid', 'tickets:read', 'tickets:write'];
    expect(scopesStillGranted(granted, ['openid', 'tickets:*'], undefined)).toEqual(granted);
    expect(scopesStillGranted(granted, ['openid', 'tickets:*'], 'tickets:read email')).toEqual(['tickets:read']);
    expect(scopesStillGranted(granted, undefined, 'openid tickets:read')).toEqual(['openid']);
  });

  it('is undefined once nothing is left, and empty for a grant without a scope', () => {
    expect(scopesStillGranted(['tickets:read'], [], undefined)).toBeUndefined();
    expect(scopesStillGranted(['tickets:read'], ['tickets:*'], 'openid')).toBeUndefined();
    expect(scopesStillGranted([], [], 'openid')).toEqual([]);
  });
});

describe('advertisedScopes', () => {
  it('advertises the default grant when nothing is configured', () => {
    expect(advertisedScopes(undefined)).toEqual(['openid', 'profile', 'email', 'offline_access']);
  });

  it('advertises the literal entries, in order, and leaves globs out', () => {
    expect(advertisedScopes(['openid', 'tickets:*', 'reports:read', '*', 'openid'])).toEqual([
      'openid',
      'reports:read',
    ]);
  });

  it('advertises nothing for an allowlist of globs only', () => {
    expect(advertisedScopes(['tickets:*'])).toEqual([]);
  });
});
