import { sha256Base64url } from '@frontmcp/utils';

import {
  wagAudienceRefusal,
  wagIdentifierRefusal,
  wagJtiStorageKey,
  wagMatches,
  wagTenantFor,
  wagTimeRefusal,
} from '../wag.claims';
import { WAG_REFUSAL_ACTORS, WagError, wagRefusalActor, type WagRefusal } from '../wag.refusals';

const NOW = 1_800_000_000;
const AS = 'https://mcp.example.com';
const limits = { now: NOW, maxAssertionLifetimeSeconds: 300 };

describe('wagTimeRefusal', () => {
  it.each<[string, Record<string, unknown>, WagRefusal | undefined]>([
    ['a grant issued an hour ahead', { iat: NOW + 3600, exp: NOW + 3660 }, 'iat_in_future'],
    ['a grant living 410 s under a 300 s cap', { iat: NOW - 10, exp: NOW + 400 }, 'lifetime_exceeded'],
    ['a grant issued 20 s ahead, within the tolerance', { iat: NOW + 20, exp: NOW + 60 }, undefined],
    ['exp: 1e15', { iat: NOW, exp: 1e15 }, 'lifetime_exceeded'],
    ['exp: 1.5', { iat: NOW, exp: 1.5 }, 'invalid_claim'],
    ['a negative iat', { iat: -1, exp: NOW + 60 }, 'invalid_claim'],
    ['exp as a string', { iat: NOW, exp: String(NOW + 60) }, 'invalid_claim'],
    ['nbf after exp', { iat: NOW, nbf: NOW + 20, exp: NOW + 10 }, 'invalid_claim'],
    ['nbf ahead of the tolerance', { iat: NOW, nbf: NOW + 31, exp: NOW + 60 }, 'not_yet_valid'],
    ['exp past the tolerance', { iat: NOW - 100, exp: NOW - 31 }, 'expired'],
    ['exp within the tolerance', { iat: NOW - 100, exp: NOW - 29 }, undefined],
    ['no exp', { iat: NOW }, 'missing_claim'],
    ['nbf = iat - 15, exp = iat + 45', { iat: NOW, nbf: NOW - 15, exp: NOW + 45 }, undefined],
  ])('%s', (_name, claims, refusal) => {
    expect(wagTimeRefusal(claims, limits)).toBe(refusal);
  });

  it('accepts the latest exp the tolerance and the cap allow, and refuses one second more', () => {
    expect(wagTimeRefusal({ iat: NOW + 30, exp: NOW + 330 }, limits)).toBeUndefined();
    expect(wagTimeRefusal({ iat: NOW + 30, exp: NOW + 331 }, limits)).toBe('lifetime_exceeded');
  });
});

describe('wagAudienceRefusal', () => {
  it('accepts the pinned issuer as a string or a one-item array', () => {
    expect(wagAudienceRefusal(AS, AS)).toBeUndefined();
    expect(wagAudienceRefusal([AS], AS)).toBeUndefined();
  });

  it.each([
    ['the token endpoint', `${AS}/oauth/token`],
    ['two audiences', [AS, 'https://other.example']],
    ['a trailing slash', `${AS}/`],
    ['another case', 'HTTPS://MCP.EXAMPLE.COM'],
    ['an empty array', []],
  ])('refuses %s', (_name, audience) => {
    expect(wagAudienceRefusal(audience, AS)).toBe('wrong_audience');
  });

  it('refuses a grant without aud', () => {
    expect(wagAudienceRefusal(undefined, AS)).toBe('missing_claim');
  });
});

describe('wagIdentifierRefusal', () => {
  it('accepts sub and jti of 1 to 255 characters', () => {
    expect(wagIdentifierRefusal({ sub: 'a', jti: 'j'.repeat(255) })).toBeUndefined();
  });

  it.each([
    ['sub of 256 characters', { sub: 's'.repeat(256), jti: 'j' }, 'invalid_claim'],
    ['jti of 256 characters', { sub: 's', jti: 'j'.repeat(256) }, 'invalid_claim'],
    ['sub with a newline', { sub: 'a\nb', jti: 'j' }, 'invalid_claim'],
    ['jti with a newline', { sub: 's', jti: 'a\n' }, 'invalid_claim'],
    ['an empty sub', { sub: '', jti: 'j' }, 'invalid_claim'],
    ['a numeric sub', { sub: 123, jti: 'j' }, 'invalid_claim'],
    ['no jti', { sub: 's' }, 'missing_claim'],
  ])('refuses %s', (_name, claims, refusal) => {
    expect(wagIdentifierRefusal(claims)).toBe(refusal);
  });
});

describe('wagMatches', () => {
  const match = { claim: 'tenant', value: '123' };

  it('matches the claim only when it is the same string', () => {
    expect(wagMatches(match, { tenant: '123' })).toBe(true);
    expect(wagMatches(match, { tenant: 123 })).toBe(false);
    expect(wagMatches(match, { tenant: ['123'] })).toBe(false);
    expect(wagMatches(match, {})).toBe(false);
  });

  it('never reads an inherited claim', () => {
    const claims = Object.create({ tenant: '123' }) as Record<string, unknown>;
    expect(wagMatches(match, claims)).toBe(false);
  });

  it('matches every grant when the entry has no match', () => {
    expect(wagMatches(undefined, { tenant: 'any' })).toBe(true);
  });
});

describe('wagTenantFor', () => {
  it("takes the entry's tenant, never the grant's", () => {
    expect(wagTenantFor({ tenant: 'acme' }, { tenant: 'globex' })).toEqual({ tenant: 'acme' });
    expect(wagTenantFor({}, { tenant: 'globex' })).toEqual({ tenant: undefined });
  });

  it('maps aud_tenant through audTenants, and refuses a grant without a mapped aud_tenant', () => {
    const entry = { audTenants: { 'acme-prod': 't1', 'acme-stg': 't2' } };
    expect(wagTenantFor(entry, { aud_tenant: 'acme-prod' })).toEqual({ tenant: 't1' });
    expect(wagTenantFor(entry, { aud_tenant: 'acme-stg' })).toEqual({ tenant: 't2' });
    expect(wagTenantFor(entry, {})).toEqual({ refusal: 'wrong_aud_tenant' });
    expect(wagTenantFor(entry, { aud_tenant: 'acme-dev' })).toEqual({ refusal: 'wrong_aud_tenant' });
    expect(wagTenantFor(entry, { aud_tenant: 'constructor' })).toEqual({ refusal: 'wrong_aud_tenant' });
    expect(wagTenantFor(entry, { aud_tenant: ['acme-prod'] })).toEqual({ refusal: 'wrong_aud_tenant' });
  });
});

describe('wagJtiStorageKey', () => {
  it('is the SHA-256 of the jti in base64url, never the raw value', () => {
    expect(wagJtiStorageKey('jti-1')).toBe(sha256Base64url('jti-1'));
    expect(wagJtiStorageKey('jti-1')).not.toContain('jti-1');
  });
});

describe('WAG refusal actors', () => {
  it('names the administrator, the platform, or a retry for each reason', () => {
    const administrator = Object.entries(WAG_REFUSAL_ACTORS)
      .filter(([, actor]) => actor === 'administrator')
      .map(([reason]) => reason);
    expect(administrator.sort()).toEqual(
      [
        'untrusted_issuer',
        'ambiguous_entry',
        'entry_disabled',
        'entry_pending',
        'wrong_aud_tenant',
        'denied_by_policy',
      ].sort(),
    );
    expect(wagRefusalActor('key_fetch_failed')).toBe('retry');
    expect(wagRefusalActor('policy_failed')).toBe('retry');
    expect(wagRefusalActor('invalid_signature')).toBe('platform');
    expect(Object.keys(WAG_REFUSAL_ACTORS)).toHaveLength(19);
  });

  it('carries the reason and the actor on the error', () => {
    const error = new WagError('wrong_aud_tenant');
    expect(error.reason).toBe('wrong_aud_tenant');
    expect(error.actor).toBe('administrator');
  });
});
