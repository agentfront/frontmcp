import { SESSION_ID_VALID_PATTERN } from '../../../context/frontmcp-context';
import { inProcessCallerKey, issuerSubjectKey, issuerTenantSubjectKey, resolveIssuer } from '../issuer-subject.utils';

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

describe('inProcessCallerKey', () => {
  const user = { iss: 'https://a.example', sub: 'u' };

  it('names the issuer, the tenant and the subject of a caller', () => {
    expect(inProcessCallerKey({ user, extra: { tenant: 'acme' } })).toBe('["https://a.example","acme","u"]');
    expect(inProcessCallerKey({ user })).toBe('["https://a.example",null,"u"]');
    expect(inProcessCallerKey({ extra: { user }, clientId: 'other' })).toBe('["https://a.example",null,"u"]');
  });

  it("names a caller without an issuer as the server's own, whatever token it sends", () => {
    expect(inProcessCallerKey({ user: { sub: 'u' }, token: 't-1' })).toBe('["direct",null,"u"]');
    expect(inProcessCallerKey({ clientId: 'u', token: 't-2' })).toBe('["direct",null,"u"]');
  });

  it('is the token of a caller without a subject, and undefined for nobody', () => {
    expect(inProcessCallerKey({ token: 't-1', user: { sub: '' } })).toBe('t-1');
    expect(inProcessCallerKey({ token: '' })).toBeUndefined();
    expect(inProcessCallerKey(undefined)).toBeUndefined();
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
