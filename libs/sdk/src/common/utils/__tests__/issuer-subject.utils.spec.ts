import { SESSION_ID_VALID_PATTERN } from '../../../context/frontmcp-context';
import { issuerSubjectKey, issuerTenantSubjectKey, resolveIssuer, subjectIssuerOf } from '../issuer-subject.utils';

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

  it.each(['', 'direct'])("names an own user whose claims have iss '%s' with the scope's sign-in", (iss) => {
    expect(subjectIssuerOf(iss, undefined, 'https://desk.example')).toBe('https://desk.example');
    expect(subjectIssuerOf(iss, undefined)).toBe(iss);
    expect(subjectIssuerOf(iss, 'https://partner.example', 'https://desk.example')).toBe('https://partner.example');
  });

  it('keeps the issuer the claims name, and the empty name of an issuer that gave none', () => {
    expect(subjectIssuerOf('https://a.example', undefined, 'https://desk.example')).toBe('https://a.example');
    expect(subjectIssuerOf('', '', 'https://desk.example')).toBe('');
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
