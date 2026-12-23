import { isPrincipalIdentity, principalIdentity, qualifiedSubject } from '../principal-identity';

const PARTNER = 'https://partner.example.com';

describe('principalIdentity', () => {
  it.each([
    ['a subject', {}, 'principal:1042'],
    ['a subject with its issuer', { issuer: PARTNER }, 'issuer-principal:https%3A%2F%2Fpartner.example.com:1042'],
    ['a subject whose issuer gave no name', { issuer: '' }, 'issuer-principal::1042'],
    ['a subject with a tenant', { tenant: 'a:b' }, 'tenant-principal:a%3Ab:principal:1042'],
    [
      'a subject with both',
      { issuer: PARTNER, tenant: 'acme' },
      'tenant-principal:acme:issuer-principal:https%3A%2F%2Fpartner.example.com:1042',
    ],
  ])('spells %s', (_label, naming, expected) => {
    expect(principalIdentity('1042', naming)).toBe(expected);
    expect(isPrincipalIdentity(expected)).toBe(true);
  });
});

describe('qualifiedSubject', () => {
  it('keeps the subject of a user that nothing else names', () => {
    expect(qualifiedSubject('1042')).toBe('1042');
    expect(qualifiedSubject('auth0|1042', { issuer: undefined, tenant: undefined })).toBe('auth0|1042');
    expect(isPrincipalIdentity('1042')).toBe(false);
  });

  it('spells a subject named with an issuer or a tenant as principalIdentity does', () => {
    expect(qualifiedSubject('1042', { issuer: PARTNER })).toBe(principalIdentity('1042', { issuer: PARTNER }));
    expect(qualifiedSubject('1042', { tenant: 'acme' })).toBe(principalIdentity('1042', { tenant: 'acme' }));
  });

  it.each(['principal:1042', 'issuer-principal:x:1042', 'tenant-principal:acme:principal:1042'])(
    'puts principal: before the subject %s, which is spelled like an identity',
    (subject) => {
      expect(qualifiedSubject(subject)).toBe(`principal:${subject}`);
    },
  );
});
