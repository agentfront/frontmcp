import { mayIssuerNameTenant } from '../issuer-tenants';

const PARTNER = 'https://partner.example.com';

describe('mayIssuerNameTenant', () => {
  it('answers from the list of the issuer, a trailing slash aside', () => {
    const options = { issuerTenants: { [`${PARTNER}/`]: ['globex'] } };

    expect(mayIssuerNameTenant(options, PARTNER, 'globex')).toBe(true);
    expect(mayIssuerNameTenant(options, PARTNER, 'acme')).toBe(false);
    expect(mayIssuerNameTenant(options, 'https://other.example.com', 'globex')).toBe(false);
  });

  it('answers what a function returns, and only true allows', () => {
    const issuerTenants = jest.fn((_issuer: string, tenant: string) => tenant.startsWith('partner-'));

    expect(mayIssuerNameTenant({ issuerTenants }, PARTNER, 'partner-1')).toBe(true);
    expect(mayIssuerNameTenant({ issuerTenants }, PARTNER, 'acme')).toBe(false);
    expect(issuerTenants).toHaveBeenCalledWith(PARTNER, 'acme');
    mayIssuerNameTenant({ issuerTenants }, `${PARTNER}/`, 'globex');
    expect(issuerTenants).toHaveBeenLastCalledWith(PARTNER, 'globex');
    expect(mayIssuerNameTenant({ issuerTenants: () => 'yes' as never }, PARTNER, 'acme')).toBe(false);
  });

  it('counts the tenants an id-jag entry lists for its issuer', () => {
    const issuers = [
      { profile: 'id-jag', issuer: PARTNER, tenants: ['globex'] },
      { profile: 'id-jag', issuer: 'https://other.example.com' },
      { profile: 'wag', issuer: PARTNER, tenants: ['initech'] },
    ];

    expect(mayIssuerNameTenant({ assertionGrants: { issuers } }, PARTNER, 'globex')).toBe(true);
    expect(mayIssuerNameTenant({ assertionGrants: { issuers } }, PARTNER, 'initech')).toBe(false);
    expect(mayIssuerNameTenant({ assertionGrants: { issuers } }, 'https://other.example.com', 'globex')).toBe(false);
  });

  it('counts the tenant or audTenants of an id-jag entry too', () => {
    const issuers = [
      { profile: 'id-jag', issuer: PARTNER, audTenants: { 'ws-1': 'globex' } },
      { profile: 'id-jag', issuer: 'https://other.example.com', tenant: 'acme' },
    ];

    expect(mayIssuerNameTenant({ assertionGrants: { issuers } }, PARTNER, 'globex')).toBe(true);
    expect(mayIssuerNameTenant({ assertionGrants: { issuers } }, PARTNER, 'ws-1')).toBe(false);
    expect(mayIssuerNameTenant({ assertionGrants: { issuers } }, 'https://other.example.com', 'acme')).toBe(true);
  });

  it('allows no tenant without either', () => {
    expect(mayIssuerNameTenant({}, PARTNER, 'acme')).toBe(false);
    expect(mayIssuerNameTenant(undefined, PARTNER, 'acme')).toBe(false);
  });
});
