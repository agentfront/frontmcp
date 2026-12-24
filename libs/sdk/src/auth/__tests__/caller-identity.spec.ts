import { detectPrincipal } from '@frontmcp/auth';

import { decidedPrincipalOf, principalIssuerOf, transparentPrincipalIssuer } from '../caller-identity';

const IDP = 'https://idp.example.com';
const PARTNER = 'https://partner.example.com';

describe('transparentPrincipalIssuer', () => {
  const transparent = { options: { mode: 'transparent', provider: IDP } as never, issuer: IDP };

  it('is the issuer of a token the provider did not issue, without a trailing slash', () => {
    expect(transparentPrincipalIssuer(transparent, PARTNER)).toBe(PARTNER);
    expect(transparentPrincipalIssuer(transparent, `${PARTNER}/`)).toBe(PARTNER);
  });

  it('is undefined for a token of the provider, whichever of the two has a trailing slash', () => {
    expect(transparentPrincipalIssuer(transparent, IDP)).toBeUndefined();
    expect(transparentPrincipalIssuer(transparent, `${IDP}/`)).toBeUndefined();
    expect(transparentPrincipalIssuer({ ...transparent, issuer: `${IDP}/` }, IDP)).toBeUndefined();
  });

  it('is undefined in another mode, and without auth options', () => {
    expect(transparentPrincipalIssuer({ options: { mode: 'local' } as never, issuer: IDP }, PARTNER)).toBeUndefined();
    expect(transparentPrincipalIssuer({}, PARTNER)).toBeUndefined();
  });
});

describe('decidedPrincipalOf', () => {
  const claims = { sub: 'billing', auth_time: 1_700_000_000, iat: 1_700_000_100 };
  const detected = detectPrincipal(claims);

  it('is the principal when the claims name another', () => {
    const decided = { ...detected, kind: 'machine' as const };

    expect(decidedPrincipalOf({ extra: { principal: decided } }, claims)).toEqual(decided);
  });

  it('is undefined when the claims name the same, and without a principal', () => {
    expect(decidedPrincipalOf({ extra: { principal: detected } }, claims)).toBeUndefined();
    expect(decidedPrincipalOf({ extra: { principal: { kind: 'robot' } } }, claims)).toBeUndefined();
    expect(decidedPrincipalOf({}, claims)).toBeUndefined();
  });
});

describe('principalIssuerOf', () => {
  it('reads what session verification recorded', () => {
    expect(principalIssuerOf({ extra: { principalIssuer: PARTNER } })).toBe(PARTNER);
    expect(principalIssuerOf({ extra: {} })).toBeUndefined();
    expect(principalIssuerOf({})).toBeUndefined();
  });
});
