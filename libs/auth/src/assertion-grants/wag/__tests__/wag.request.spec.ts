import { wagClientCredentials, wagProofMatches, wagResourceListed, wagResourceOf } from '../wag.request';
import type { WagClaims } from '../wag.verifier';

const CANONICAL = 'https://mcp.example.com/mcp';
const sameUrl = (provided: string, canonical: string) => new URL(provided).href === new URL(canonical).href;

function claimsWith(extra: Record<string, unknown> = {}): WagClaims {
  return { iss: 'https://wip.example.com', sub: 'agent-7', jti: 'j', exp: 2, iat: 1, ...extra };
}

describe('wagResourceOf', () => {
  it('takes the one resource that names the canonical resource', () => {
    expect(wagResourceOf(CANONICAL, CANONICAL, sameUrl)).toEqual({ value: CANONICAL });
    expect(wagResourceOf([CANONICAL], CANONICAL, sameUrl)).toEqual({ value: CANONICAL });
  });

  it.each([
    ['missing', undefined, 'resource_missing'],
    ['empty', '', 'resource_missing'],
    ['repeated', [CANONICAL, CANONICAL], 'resource_repeated'],
    ['with a fragment', `${CANONICAL}#part`, 'resource_invalid'],
    ['relative', '/mcp', 'resource_invalid'],
    ['not http(s)', 'urn:example:mcp', 'resource_invalid'],
    ['another server', 'https://other.example.com/mcp', 'resource_mismatch'],
    ['with a query the canonical lacks', `${CANONICAL}?tenant=a`, 'resource_mismatch'],
    ['that is null', null, 'resource_invalid'],
    ['that is a number', 42, 'resource_invalid'],
    ['in a list that holds a number', [42], 'resource_invalid'],
  ])('refuses a resource %s', (_name, value, refusal) => {
    expect(wagResourceOf(value, CANONICAL, sameUrl)).toEqual({ refusal });
  });

  it('accepts a query the canonical resource has too', () => {
    const withQuery = `${CANONICAL}?v=1`;
    expect(wagResourceOf(withQuery, withQuery, sameUrl)).toEqual({ value: withQuery });
  });

  it('compares with the matcher it is given', () => {
    expect(wagResourceOf(`${CANONICAL}/`, CANONICAL, () => true)).toEqual({ value: `${CANONICAL}/` });
    expect(wagResourceOf(CANONICAL, CANONICAL, () => false)).toEqual({ refusal: 'resource_mismatch' });
  });
});

describe('wagResourceListed', () => {
  it('lets an entry without resources issue for any resource', () => {
    expect(wagResourceListed({}, CANONICAL, sameUrl)).toBe(true);
  });

  it('lets an entry that lists resources issue only for a listed one', () => {
    const entry = { resources: ['https://other.example.com/mcp', CANONICAL] };
    expect(wagResourceListed(entry, CANONICAL, sameUrl)).toBe(true);
    expect(wagResourceListed(entry, 'https://third.example.com/mcp', sameUrl)).toBe(false);
    expect(wagResourceListed({ resources: [] }, CANONICAL, sameUrl)).toBe(false);
  });
});

describe('wagProofMatches', () => {
  it('accepts a grant with no key binding, with or without a proof', () => {
    expect(wagProofMatches(claimsWith(), undefined)).toBe(true);
    expect(wagProofMatches(claimsWith(), 'thumbprint')).toBe(true);
  });

  it('accepts a bound grant only with a proof of that key', () => {
    const bound = claimsWith({ cnf: { jkt: 'thumbprint' } });
    expect(wagProofMatches(bound, 'thumbprint')).toBe(true);
    expect(wagProofMatches(bound, 'other')).toBe(false);
    expect(wagProofMatches(bound, undefined)).toBe(false);
  });

  it.each([null, 'thumbprint', {}, { jkt: 7 }])('refuses a malformed cnf %p', (cnf) => {
    expect(wagProofMatches(claimsWith({ cnf }), 'thumbprint')).toBe(false);
  });
});

describe('wagClientCredentials', () => {
  it('ignores a request with no credentials, a bare client_id included', () => {
    expect(wagClientCredentials({})).toBe('none');
    expect(wagClientCredentials({ basicAndBody: false })).toBe('none');
  });

  it('authenticates one method', () => {
    expect(wagClientCredentials({ clientSecret: 's' })).toBe('authenticate');
    expect(wagClientCredentials({ clientAssertion: 'a' })).toBe('authenticate');
  });

  it('refuses two methods at once', () => {
    expect(wagClientCredentials({ clientSecret: 's', clientAssertion: 'a' })).toBe('conflicting');
    expect(wagClientCredentials({ clientSecret: 's', basicAndBody: true })).toBe('conflicting');
  });
});
