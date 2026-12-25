import { SESSION_ID_VALID_PATTERN } from '../../../context/frontmcp-context';
import {
  callerOf,
  filledInSubjectOf,
  inProcessCallerKey,
  isFilledInCaller,
  issuerOfSubject,
  issuerSubjectKey,
  issuerTenantSubjectKey,
  resolveIssuer,
  subjectIssuerOf,
  withPlainUser,
} from '../issuer-subject.utils';

describe('resolveIssuer', () => {
  it('reads the issuer of the claims at the top level or under extra.user', () => {
    expect(resolveIssuer({ user: { iss: 'https://a.example', sub: 'u' } })).toBe('https://a.example');
    expect(resolveIssuer({ extra: { user: { iss: 'https://a.example', sub: 'u' } } })).toBe('https://a.example');
  });

  it('is empty when the token names no issuer', () => {
    expect(resolveIssuer({ user: { sub: 'u' } })).toBe('');
    expect(resolveIssuer(undefined)).toBe('');
  });

  it('is the issuer that named the subject when the token names another one (principalIssuer)', () => {
    const user = { iss: 'https://mcp.example', sub: 'u' };

    expect(resolveIssuer({ user, extra: { user, principalIssuer: 'https://partner.example' } })).toBe(
      'https://partner.example',
    );
  });

  it("keeps a transparent token's iss as written when principalIssuer is that issuer", () => {
    const user = { iss: 'https://partner.example/', sub: 'u' };

    expect(resolveIssuer({ user, extra: { user, principalIssuer: 'https://partner.example' } })).toBe(
      'https://partner.example/',
    );
  });
});

describe('subjectIssuerOf', () => {
  it("is the token's issuer without another issuer", () => {
    expect(subjectIssuerOf('https://mcp.example', undefined)).toBe('https://mcp.example');
    expect(subjectIssuerOf('https://mcp.example', '')).toBe('https://mcp.example');
  });

  it('is principalIssuer when it names another issuer', () => {
    expect(subjectIssuerOf('https://mcp.example', 'https://partner.example')).toBe('https://partner.example');
  });

  it("keeps the token's issuer when principalIssuer is that issuer with or without a trailing slash", () => {
    expect(subjectIssuerOf('https://a.example', 'https://a.example/')).toBe('https://a.example');
    expect(subjectIssuerOf('https://a.example/', 'https://a.example')).toBe('https://a.example/');
  });

  it.each(['', 'direct', 'webmcp'])("is signInIssuer for a user whose claims have iss '%s'", (iss) => {
    expect(subjectIssuerOf(iss, undefined, 'https://partner.example')).toBe('https://partner.example');
    expect(subjectIssuerOf('https://a.example', undefined, 'https://partner.example')).toBe('https://a.example');
  });
});

describe('issuerSubjectKey', () => {
  it('joins the issuer, in base64url, and the subject', () => {
    expect(issuerSubjectKey('https://a.example', 'user-1')).toBe('aHR0cHM6Ly9hLmV4YW1wbGU:user-1');
  });

  it('gives two issuers with the same subject two keys', () => {
    expect(issuerSubjectKey('https://a.example', 'user-1')).not.toBe(issuerSubjectKey('https://b.example', 'user-1'));
  });

  it('never gives two pairs one key when a part holds a colon', () => {
    expect(issuerSubjectKey('a', 'b:c')).not.toBe(issuerSubjectKey('a:b', 'c'));
  });

  it('keeps to the characters a session id allows', () => {
    expect(issuerSubjectKey('https://a.example/tenant?x=1', 'user-1')).toMatch(SESSION_ID_VALID_PATTERN);
  });

  it('is the subject alone, as up to 1.12.0, for a token without an issuer', () => {
    expect(issuerSubjectKey('', 'user-1')).toBe('user-1');
  });
});

describe('issuerTenantSubjectKey (#1630)', () => {
  it('is exactly issuerSubjectKey without a tenant', () => {
    expect(issuerTenantSubjectKey('https://a.example', undefined, 'user-1')).toBe(
      issuerSubjectKey('https://a.example', 'user-1'),
    );
    expect(issuerTenantSubjectKey('', undefined, 'user-1')).toBe('user-1');
  });

  it('gives the same subject in two tenants two keys, and none a key without a tenant has', () => {
    const acme = issuerTenantSubjectKey('https://a.example', 'acme', 'user-1');
    const globex = issuerTenantSubjectKey('https://a.example', 'globex', 'user-1');

    expect(acme).not.toBe(globex);
    expect(acme).not.toBe(issuerSubjectKey('https://a.example', 'user-1'));
    expect(acme).toMatch(SESSION_ID_VALID_PATTERN);
  });
});

describe('callerOf', () => {
  const user = { iss: 'https://a.example', sub: 'u' };

  it('is the subject of the token with the issuer that named it', () => {
    expect(callerOf({ user, clientId: 'u' })).toEqual({ sub: 'u', issuer: 'https://a.example' });
    expect(callerOf({ extra: { user }, clientId: 'app' })).toEqual({ sub: 'u', issuer: 'https://a.example' });
  });

  it('is the user a host names in `extra`, `userId` before `sub`', () => {
    expect(callerOf({ user, extra: { userId: 'u-1', sub: 'u-2' } })?.sub).toBe('u-1');
    expect(callerOf({ user, extra: { userId: '', sub: 'u-2' } })?.sub).toBe('u-2');
  });

  it('takes a number for its text, wherever a host gives it', () => {
    for (const id of [7, 7n, '7']) {
      const callers = [{ extra: { userId: id } }, { extra: { sub: id } }, { user: { sub: id } }, { clientId: id }];
      expect(callers.map((caller) => callerOf(caller)?.sub)).toEqual(['7', '7', '7', '7']);
    }
    expect(callerOf({ user, extra: { userId: 0 } })?.sub).toBe('0');
  });

  it('goes on to the next id after one that is empty or no number', () => {
    for (const id of ['', NaN, Infinity, null]) {
      expect(callerOf({ user: { sub: id }, clientId: 'app', extra: { userId: id, sub: 'u-2' } })?.sub).toBe('u-2');
      expect(callerOf({ user: { sub: id }, clientId: 'app', extra: { userId: id } })?.sub).toBe('app');
    }
  });

  it('says when only a client id names the caller', () => {
    expect(callerOf({ clientId: 'app' })).toEqual({ sub: 'app', issuer: '', isClientId: true });
    expect(callerOf({ user: { email: 'u@a.example' }, clientId: 'app' })?.isClientId).toBe(true);
  });

  it('has the tenant, and the issuer to keep the subject with when it is not the server’s own', () => {
    const extra = { tenant: 'acme', principalIssuer: 'https://b.example' };

    expect(callerOf({ user, extra })).toEqual({
      sub: 'u',
      issuer: 'https://b.example',
      keptIssuer: 'https://b.example',
      tenant: 'acme',
    });
    expect(callerOf({ user, extra: { signInIssuer: 'https://a.example' } })?.keptIssuer).toBe('https://a.example');
  });

  it('is undefined for an auth info without a subject', () => {
    expect(callerOf({ token: 't-1', user: { sub: '' } })).toBeUndefined();
    expect(callerOf(undefined)).toBeUndefined();
  });

  it('fills in no other subjects than these', () => {
    const hash = '0123456789abcdef'.repeat(2);
    const isFilledIn = (sub: string) => isFilledInCaller({ user: { sub }, clientId: sub });

    expect(['direct', `direct:${hash}`, 'anon:webmcp', `anon:webmcp:${hash}`].every(isFilledIn)).toBe(true);
    expect(['anon:1', 'anon:webmcp2', 'direct:u', 'u'].some(isFilledIn)).toBe(false);
  });

  it('knows a user a host names `direct` in `extra` as that user', () => {
    const filledIn = { user: { sub: 'direct' }, clientId: 'direct' };

    expect(isFilledInCaller({ ...filledIn, extra: { userId: 'direct' } })).toBe(false);
    expect(isFilledInCaller({ ...filledIn, extra: { sub: 'direct' } })).toBe(false);
    expect(isFilledInCaller({ ...filledIn, extra: { userId: '' } })).toBe(true);
    expect(isFilledInCaller(undefined)).toBe(false);
  });

  it('fills in a subject for each token of callers that nothing else names', () => {
    expect(filledInSubjectOf({ token: 't-1' })).toMatch(/^direct:[0-9a-f]{32}$/);
    expect(filledInSubjectOf({ token: 't-1' })).not.toBe(filledInSubjectOf({ token: 't-2' }));
    expect(filledInSubjectOf({ token: 't-1', extra: { userId: 'u' } })).toBe('direct');
    expect(filledInSubjectOf(undefined)).toBe('direct');
  });
});

describe('withPlainUser', () => {
  it('has the user of `extra` as `user`, and `user` before it', () => {
    const extra = { user: { iss: 'https://a.example', sub: 'u' }, tenant: 'acme' };

    expect(withPlainUser({ extra })).toEqual({ user: extra.user, extra });
    expect(withPlainUser({ user: { sub: 'service' }, extra })).toEqual({ user: { sub: 'service' }, extra });
  });

  it('has the subject and the client id as text', () => {
    // @ts-expect-error an id is typed as text; a host without types may give a number
    expect(withPlainUser({ user: { sub: 7, name: 'U' }, clientId: 8 })).toEqual({
      user: { sub: '7', name: 'U' },
      clientId: '8',
    });
    expect(withPlainUser({ extra: { user: { sub: 7n } } }).extra).toEqual({ user: { sub: 7n } });
  });

  it('leaves an auth info that has both, or nobody', () => {
    for (const info of [{ user: { sub: 'u' }, clientId: 'u' }, { user: { sub: '' } }, { token: 't-1' }, {}]) {
      expect(withPlainUser(info)).toBe(info);
    }
  });
});

describe('issuerOfSubject', () => {
  const [idp, partner] = ['https://idp.example', 'https://partner.example'];

  it('is the issuer of the claims, unless they name another user than the host does', () => {
    expect(issuerOfSubject({ user: { sub: 'u' }, extra: { signInIssuer: partner } }, idp)).toBe(idp);
    expect(issuerOfSubject({ extra: { userId: 'ada', signInIssuer: partner } }, idp)).toBe(partner);
    expect(issuerOfSubject({ extra: { sub: 'ada', signInIssuer: partner } }, idp)).toBe(partner);
    expect(issuerOfSubject({ extra: { userId: 'ada' } }, idp)).toBe(idp);
  });

  it('is principalIssuer first, and the issuer as the claims write it', () => {
    const extra = { userId: 'ada', signInIssuer: idp };

    expect(issuerOfSubject({ extra: { ...extra, principalIssuer: partner } }, idp)).toBe(partner);
    expect(issuerOfSubject({ extra }, `${idp}/`)).toBe(`${idp}/`);
    expect(issuerOfSubject({ extra }, undefined)).toBe(idp);
    expect(issuerOfSubject(undefined, undefined)).toBe('');
  });
});

describe('inProcessCallerKey', () => {
  const user = { iss: 'https://a.example', sub: 'u' };

  it('names the tenant, the subject, and an issuer that is not the server’s own', () => {
    const extra = { signInIssuer: 'https://a.example' };

    expect(inProcessCallerKey({ user, extra: { ...extra, tenant: 'acme' } })).toBe('["https://a.example","acme","u"]');
    expect(inProcessCallerKey({ user, extra })).toBe('["https://a.example",null,"u"]');
    expect(inProcessCallerKey({ extra: { ...extra, user }, clientId: 'other' })).toBe('["https://a.example",null,"u"]');
  });

  it('names a user of the server’s own once, with its issuer or without one, whatever token it sends', () => {
    expect(inProcessCallerKey({ user, token: 't-1' })).toBe('[null,null,"u"]');
    expect(inProcessCallerKey({ user: { sub: 'u' }, token: 't-2' })).toBe('[null,null,"u"]');
    expect(inProcessCallerKey({ clientId: 'u', token: 't-3' })).toBe('[null,null,"u"]');
  });

  it('names the user of `extra` first, as approvals and Remember do', () => {
    expect(inProcessCallerKey({ user, extra: { userId: 'u-1', sub: 'u-2' } })).toBe('[null,null,"u-1"]');
    expect(inProcessCallerKey({ extra: { sub: 'u-2' }, clientId: 'app' })).toBe('[null,null,"u-2"]');
  });

  it('is the token and the tenant of a caller without a subject, and undefined for nobody', () => {
    expect(inProcessCallerKey({ token: 't-1', user: { sub: '' } })).toBe('["t-1"]');
    expect(inProcessCallerKey({ token: 't-1', extra: { tenant: 'acme' } })).toBe('["t-1","acme"]');
    expect(inProcessCallerKey({ extra: { tenant: 'acme' } })).toBe('[null,"acme"]');
    expect(inProcessCallerKey({ token: '' })).toBeUndefined();
    expect(inProcessCallerKey(undefined)).toBeUndefined();
  });
});
