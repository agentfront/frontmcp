import { grantSubjectOf, providerNamesOtherIssuers, type GrantSubjectPolicy } from '../grant-subject';

const PROVIDER = 'https://idp.example.com';
const PARTNER = 'https://partner.example.com';

const remote = (namesOtherIssuers: boolean): GrantSubjectPolicy => ({
  mode: 'remote',
  providerIssuer: PROVIDER,
  providerNamesOtherIssuers: namesOtherIssuers,
});

describe('providerNamesOtherIssuers', () => {
  it('is true with verifyIssuer: false, or an additional issuer other than its own', () => {
    expect(providerNamesOtherIssuers({ verifyIssuer: false }, PROVIDER)).toBe(true);
    expect(providerNamesOtherIssuers({ additionalIssuers: [PARTNER] }, PROVIDER)).toBe(true);
  });

  it('is false for its own issuer alone, a trailing slash aside', () => {
    expect(providerNamesOtherIssuers({}, PROVIDER)).toBe(false);
    expect(providerNamesOtherIssuers({ additionalIssuers: [`${PROVIDER}/`] }, PROVIDER)).toBe(false);
  });
});

describe('grantSubjectOf', () => {
  it('keeps the issuer a grant records, in any mode', () => {
    const named = { subjectIssuer: PARTNER };

    expect(grantSubjectOf(named, remote(true))).toEqual({ subjectIssuer: PARTNER, subjectOrigin: 'issuer' });
    expect(grantSubjectOf(named, { mode: 'local', hasProviders: true })).toEqual({
      subjectIssuer: PARTNER,
      subjectOrigin: 'issuer',
    });
  });

  it("reads a remote grant without an issuer as its provider's, unless the provider names other issuers", () => {
    expect(grantSubjectOf({}, remote(false))).toEqual({ subjectIssuer: PROVIDER, subjectOrigin: 'issuer' });
    expect(grantSubjectOf({ subjectOrigin: 'server' }, remote(true))).toBe('sign_in_again');
  });

  it('keeps the origin a local grant records, and refuses one without it when a provider could have named it', () => {
    expect(grantSubjectOf({ subjectOrigin: 'server' }, { mode: 'local', hasProviders: true })).toEqual({
      subjectOrigin: 'server',
    });
    expect(grantSubjectOf({}, { mode: 'local', hasProviders: true })).toBe('sign_in_again');
    expect(grantSubjectOf({}, { mode: 'local', hasProviders: false })).toEqual({});
  });
});
