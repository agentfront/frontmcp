import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import type { AssertionGrantEntryFields } from '../../assertion-grants.types';
import { WAG_REFUSAL_ACTORS, WagError, type WagRefusal } from '../wag.refusals';
import type { WagGrantEntry } from '../wag.types';
import { WagVerifier, type WagVerifierDeps, type WagVerifierOptions } from '../wag.verifier';

const WIP = 'https://wip.example.com';
const AS = 'https://mcp.example.com';
const NOW_MS = 1_800_000_000_000;
const NOW = NOW_MS / 1000;

let ecKey: CryptoKey;
let ecJwk: JWK;
let otherKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256', { extractable: true });
  ecKey = pair.privateKey;
  ecJwk = { ...(await exportJWK(pair.publicKey)), alg: 'ES256' };
  otherKey = (await generateKeyPair('ES256')).privateKey;
});

const entry = (fields: Partial<WagGrantEntry> = {}): WagGrantEntry => ({
  profile: 'wag',
  id: 'acme',
  issuer: WIP,
  jwks: { keys: [ecJwk] },
  ...fields,
});

const claims = (overrides: Record<string, unknown> = {}) => ({
  iss: WIP,
  sub: 'agent-1',
  aud: AS,
  jti: 'jti-1',
  iat: NOW,
  exp: NOW + 60,
  ...overrides,
});

const header = (overrides: Record<string, unknown> = {}) => ({ alg: 'ES256', typ: 'oauth-wag+jwt', ...overrides });

const base64url = (text: string) => Buffer.from(text).toString('base64url');

/** An ES256 JWS over any header and payload text. */
async function signed(
  protectedHeader: Record<string, unknown>,
  payload: string | Record<string, unknown>,
  key: CryptoKey = ecKey,
): Promise<string> {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const input = `${base64url(JSON.stringify(protectedHeader))}.${base64url(body)}`;
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(input));
  return `${input}.${Buffer.from(signature).toString('base64url')}`;
}

const grant = (overrides: Record<string, unknown> = {}) => signed(header(), claims(overrides));

function verifierOf(
  issuers: AssertionGrantEntryFields[],
  options: Partial<WagVerifierOptions> = {},
  deps: WagVerifierDeps = {},
): WagVerifier {
  return new WagVerifier({ issuers, ...options }, { now: () => NOW_MS, ...deps });
}

async function refusalOf(verifier: WagVerifier, assertion: string, audience = AS): Promise<string | undefined> {
  try {
    await verifier.verify({ assertion, audience });
    return undefined;
  } catch (error) {
    return error instanceof WagError ? error.reason : String(error);
  }
}

const refusal = (assertion: string, issuers: AssertionGrantEntryFields[] = [entry()]) =>
  refusalOf(verifierOf(issuers), assertion);

describe('WagVerifier', () => {
  it("returns the grant's entry, claims and tenant", async () => {
    const sole = entry({ tenant: 'acme' });
    const verified = await verifierOf([sole]).verify({ assertion: await grant(), audience: AS });

    expect(verified.entry).toBe(sole);
    expect(verified.claims).toMatchObject({ sub: 'agent-1', jti: 'jti-1' });
    expect(verified.tenant).toBe('acme');
  });

  it('says how long the key lookup took, and names the entry of a refusal after the lookup', async () => {
    const verified = await verifierOf([entry()]).verify({ assertion: await grant(), audience: AS });
    expect(verified.keyFetchMs).toBeGreaterThanOrEqual(0);

    const refused = await verifierOf([entry()])
      .verify({ assertion: await grant({ aud: 'https://other.example.com' }), audience: AS })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(WagError);
    expect((refused as WagError).entryId).toBe('acme');
    expect((refused as WagError).keyFetchMs).toBeGreaterThanOrEqual(0);

    const untrusted = await verifierOf([entry()])
      .verify({ assertion: await grant({ iss: 'https://unknown.example.com' }), audience: AS })
      .catch((error: unknown) => error);
    expect((untrusted as WagError).entryId).toBeUndefined();
  });

  it('refuses a scope claim that is not a string, and accepts an absent or string one', async () => {
    expect(await refusal(await grant({ scope: 42 }))).toBe('invalid_claim');
    expect(await refusal(await grant({ scope: ['read'] }))).toBe('invalid_claim');
    expect(await refusal(await grant({ scope: 'read write' }))).toBeUndefined();
    expect(await refusal(await grant())).toBeUndefined();
  });

  it("takes the tenant from the entry, never from the grant's tenant claim", async () => {
    const verified = await verifierOf([entry({ tenant: 'acme' })]).verify({
      assertion: await grant({ tenant: 'globex' }),
      audience: AS,
    });
    expect(verified.tenant).toBe('acme');
  });

  it('maps aud_tenant through audTenants, and refuses a grant without one', async () => {
    const verifier = verifierOf([entry({ audTenants: { 'acme-prod': 't1', 'acme-stg': 't2' } })]);

    await expect(
      verifier.verify({ assertion: await grant({ aud_tenant: 'acme-prod' }), audience: AS }),
    ).resolves.toHaveProperty('tenant', 't1');
    await expect(
      verifier.verify({ assertion: await grant({ aud_tenant: 'acme-stg' }), audience: AS }),
    ).resolves.toHaveProperty('tenant', 't2');
    expect(await refusalOf(verifier, await grant())).toBe('wrong_aud_tenant');
  });

  it("accepts typ in any case, with or without 'application/'", async () => {
    expect(await refusal(await signed(header({ typ: 'APPLICATION/OAUTH-WAG+JWT' }), claims()))).toBeUndefined();
    expect(await refusal(await signed(header({ typ: 'application/oauth-wag+jwt' }), claims()))).toBeUndefined();
  });

  it('refuses an ID-JAG, a plain JWT and an untyped one with wrong_type', async () => {
    expect(await refusal(await signed(header({ typ: 'oauth-id-jag+jwt' }), claims()))).toBe('wrong_type');
    expect(await refusal(await signed(header({ typ: 'JWT' }), claims()))).toBe('wrong_type');
    expect(await refusal(await signed({ alg: 'ES256' }, claims()))).toBe('wrong_type');
  });

  describe('times', () => {
    it.each<[string, Record<string, unknown>, WagRefusal | undefined]>([
      ['iat an hour ahead', { iat: NOW + 3600, exp: NOW + 3660 }, 'iat_in_future'],
      ['a 410 s lifetime under a 300 s cap', { iat: NOW - 10, exp: NOW + 400 }, 'lifetime_exceeded'],
      ['iat 20 s ahead', { iat: NOW + 20, exp: NOW + 60 }, undefined],
      ['exp: 1e15', { exp: 1e15 }, 'lifetime_exceeded'],
      ['exp: 1.5', { exp: 1.5 }, 'expired'],
      ['nbf after exp', { nbf: NOW + 20, exp: NOW + 10 }, 'invalid_claim'],
      [
        'nbf = iat - 15, exp = iat + 45, aud as a one-item array',
        { nbf: NOW - 15, exp: NOW + 45, aud: [AS] },
        undefined,
      ],
      ['an iat older than the cap', { iat: NOW - 400, exp: NOW + 10 }, 'lifetime_exceeded'],
    ])('%s', async (_name, overrides, expected) => {
      expect(await refusal(await grant(overrides))).toBe(expected);
    });

    it('applies a lower maxAssertionLifetimeSeconds', async () => {
      expect(await refusal(await grant({ exp: NOW + 120 }), [entry({ maxAssertionLifetimeSeconds: 60 })])).toBe(
        'lifetime_exceeded',
      );
    });
  });

  it('refuses aud equal to the token endpoint', async () => {
    expect(await refusal(await grant({ aud: `${AS}/oauth/token` }))).toBe('wrong_audience');
  });

  it.each([
    ['sub of 256 characters', { sub: 's'.repeat(256) }],
    ['jti of 256 characters', { jti: 'j'.repeat(256) }],
    ['sub with a newline', { sub: 'agent\n1' }],
    ['jti with a newline', { jti: 'jti\n1' }],
  ])('refuses %s', async (_name, overrides) => {
    expect(await refusal(await grant(overrides))).toBe('invalid_claim');
  });

  describe('entry lookup', () => {
    const tenantEntry = (id: string, value: string) => entry({ id, match: { claim: 'tenant', value } });

    it('matches a string claim only', async () => {
      const issuers = [tenantEntry('acme', '123')];
      expect(await refusal(await grant({ tenant: '123' }), issuers)).toBeUndefined();
      expect(await refusal(await grant({ tenant: 123 }), issuers)).toBe('untrusted_issuer');
      expect(await refusal(await grant({ tenant: ['123'] }), issuers)).toBe('untrusted_issuer');
    });

    it('refuses an assertion that matches two entries and logs it at error level', async () => {
      const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
      const verifier = verifierOf([tenantEntry('a', '123'), tenantEntry('b', '123')], { logger });

      expect(await refusalOf(verifier, await grant({ tenant: '123' }))).toBe('ambiguous_entry');
      expect(logger.error).toHaveBeenCalledTimes(1);
    });

    it('picks the entry whose match value the grant carries', async () => {
      const second = tenantEntry('b', '456');
      const verified = await verifierOf([tenantEntry('a', '123'), second]).verify({
        assertion: await grant({ tenant: '456' }),
        audience: AS,
      });
      expect(verified.entry).toBe(second);
    });

    it('resolves duplicate claim members to the same entry before and after verification', async () => {
      const second = tenantEntry('b', '456');
      const body = JSON.stringify(claims()).slice(0, -1);
      const assertion = await signed(header(), `${body},"tenant":"123","tenant":"456"}`);

      const verified = await verifierOf([tenantEntry('a', '123'), second]).verify({ assertion, audience: AS });
      expect(verified.entry).toBe(second);
    });

    it("does not match an entry 'https://x/' for iss 'https://x'", async () => {
      expect(await refusal(await grant({ iss: 'https://x' }), [entry({ issuer: 'https://x/' })])).toBe(
        'untrusted_issuer',
      );
    });

    it('verifies a wag grant only under the wag entry keys when an id-jag entry shares the issuer', async () => {
      const idJagKeys = { keys: [await exportJWK((await generateKeyPair('ES256')).publicKey)] };
      const issuers: AssertionGrantEntryFields[] = [{ profile: 'id-jag', issuer: WIP, jwks: idJagKeys }, entry()];

      expect(await refusal(await grant(), issuers)).toBeUndefined();
      expect(await refusal(await signed(header(), claims(), otherKey), issuers)).toBe('invalid_signature');
    });

    it('refuses an entry disabled while its keys were fetched', async () => {
      const entryStatus = jest.fn<'active' | 'disabled', [WagGrantEntry]>();
      entryStatus.mockReturnValueOnce('active').mockReturnValue('disabled');
      const verifier = verifierOf([entry()], { entryStatus });

      expect(await refusalOf(verifier, await grant())).toBe('entry_disabled');
      expect(entryStatus).toHaveBeenCalledTimes(2);
    });

    it('reads the status of a static entry from entryStatus when a registry holds other entries', async () => {
      const registry = {
        entriesFor: async () => [],
        statusOf: () => undefined,
        activationOf: () => undefined,
        activate: async () => false,
      };
      const verifier = verifierOf([entry()], { registry, entryStatus: () => 'disabled' });

      expect(await refusalOf(verifier, await grant())).toBe('entry_disabled');
    });

    it('passes a failure that is not a refusal through unchanged', async () => {
      const failure = new Error('status lookup failed');
      const verifier = verifierOf([entry()], {
        entryStatus: () => {
          throw failure;
        },
      });

      await expect(verifier.verify({ assertion: await grant(), audience: AS })).rejects.toBe(failure);
    });

    it('refuses a disabled or pending entry before any key fetch', async () => {
      const fetchFor = jest.fn();
      const remote = entry({ jwks: undefined, jwksUri: `${WIP}/jwks` });
      const statusOf = (status: 'disabled' | 'pending') =>
        verifierOf([remote], { entryStatus: () => status }, { fetchFor, resolveHost: jest.fn() });

      expect(await refusalOf(statusOf('disabled'), await grant())).toBe('entry_disabled');
      expect(await refusalOf(statusOf('pending'), await grant())).toBe('entry_pending');
      expect(fetchFor).not.toHaveBeenCalled();
    });
  });

  describe('keys', () => {
    it('refuses an RSA key without alg for a PS256 grant when the entry allows RS256 only', async () => {
      const pss = await generateKeyPair('PS256', { extractable: true });
      const rsaJwk = await exportJWK(pss.publicKey);
      const assertion = await new SignJWT(claims()).setProtectedHeader(header({ alg: 'PS256' })).sign(pss.privateKey);

      expect(await refusal(assertion, [entry({ jwks: { keys: [rsaJwk] }, algorithms: ['RS256'] })])).toBe(
        'alg_not_allowed',
      );
      expect(await refusal(assertion, [entry({ jwks: { keys: [rsaJwk] }, algorithms: ['PS256'] })])).toBeUndefined();
    });

    it('tries each fitting key when the grant names no kid', async () => {
      const second = await generateKeyPair('ES256', { extractable: true });
      const keys = [ecJwk, { ...(await exportJWK(second.publicKey)), alg: 'ES256' }];

      expect(
        await refusal(await signed(header(), claims(), second.privateKey), [entry({ jwks: { keys } })]),
      ).toBeUndefined();
      expect(await refusal(await signed(header(), claims(), otherKey), [entry({ jwks: { keys } })])).toBe(
        'invalid_signature',
      );
    });

    it('refuses with key_fetch_failed when the key set cannot be fetched', async () => {
      const remote = entry({ jwks: undefined, jwksUri: `${WIP}/jwks` });
      const verifier = verifierOf(
        [remote],
        {},
        {
          resolveHost: async () => ({
            allowed: true,
            reason: '',
            addresses: [{ address: '93.184.216.34', family: 4 }],
          }),
          fetchFor: () => async () => new Response('down', { status: 503 }),
        },
      );

      expect(await refusalOf(verifier, await grant())).toBe('key_fetch_failed');
    });

    it('fetches nothing for a grant whose header is refused', async () => {
      const fetchFor = jest.fn();
      const resolveHost = jest.fn();
      const verifier = verifierOf([entry({ jwks: undefined, jwksUri: `${WIP}/jwks` })], {}, { fetchFor, resolveHost });
      const unsigned = `${base64url(JSON.stringify(header({ alg: 'none' })))}.${base64url(JSON.stringify(claims()))}.`;
      const hs256 = await new SignJWT(claims())
        .setProtectedHeader(header({ alg: 'HS256' }))
        .sign(new TextEncoder().encode(JSON.stringify(ecJwk)));

      expect(await refusalOf(verifier, unsigned)).toBe('alg_not_allowed');
      expect(await refusalOf(verifier, hs256)).toBe('alg_not_allowed');
      expect(fetchFor).not.toHaveBeenCalled();
      expect(resolveHost).not.toHaveBeenCalled();
    });
  });

  it('gives each assertion refusal reason for one case', async () => {
    const remote = entry({
      id: 'remote',
      issuer: 'https://remote.example.com',
      jwks: undefined,
      jwksUri: 'https://remote.example.com/jwks',
    });
    const tenanted = entry({ id: 'tenanted', issuer: 'https://tenanted.example.com', audTenants: { prod: 't1' } });
    const disabled = entry({ id: 'disabled', issuer: 'https://disabled.example.com' });
    const pending = entry({ id: 'pending', issuer: 'https://pending.example.com' });
    const twinA = entry({ id: 'twin-a', issuer: 'https://twin.example.com', match: { claim: 'org', value: '1' } });
    const twinB = entry({ id: 'twin-b', issuer: 'https://twin.example.com', match: { claim: 'org', value: '1' } });
    const verifier = verifierOf(
      [entry(), remote, tenanted, disabled, pending, twinA, twinB],
      {
        entryStatus: (candidate) =>
          candidate === disabled ? 'disabled' : candidate === pending ? 'pending' : 'active',
      },
      {
        resolveHost: async () => ({ allowed: true, reason: '', addresses: [{ address: '93.184.216.34', family: 4 }] }),
        fetchFor: () => async () => new Response('down', { status: 503 }),
      },
    );
    const cases: Array<[WagRefusal, Promise<string>]> = [
      ['malformed', Promise.resolve('not-a-jwt')],
      ['wrong_type', signed(header({ typ: 'JWT' }), claims())],
      ['alg_not_allowed', Promise.resolve(`${base64url(JSON.stringify(header({ alg: 'none' })))}.${base64url('{}')}.`)],
      ['untrusted_issuer', grant({ iss: 'https://unknown.example.com' })],
      ['ambiguous_entry', grant({ iss: 'https://twin.example.com', org: '1' })],
      ['entry_disabled', grant({ iss: 'https://disabled.example.com' })],
      ['entry_pending', grant({ iss: 'https://pending.example.com' })],
      ['invalid_signature', signed(header(), claims(), otherKey)],
      ['key_fetch_failed', grant({ iss: 'https://remote.example.com' })],
      ['wrong_audience', grant({ aud: 'https://other.example.com' })],
      ['expired', grant({ iat: NOW - 120, exp: NOW - 60 })],
      ['not_yet_valid', grant({ nbf: NOW + 45, exp: NOW + 90 })],
      ['iat_in_future', grant({ iat: NOW + 60, exp: NOW + 90 })],
      ['lifetime_exceeded', grant({ exp: NOW + 400 })],
      ['missing_claim', grant({ jti: undefined })],
      ['invalid_claim', grant({ sub: '' })],
      ['wrong_aud_tenant', grant({ iss: 'https://tenanted.example.com', aud_tenant: 'staging' })],
    ];
    const seen: string[] = [];
    for (const [expected, assertion] of cases) {
      expect([expected, await refusalOf(verifier, await assertion)]).toEqual([expected, expected]);
      seen.push(expected);
    }
    const policyReasons = ['denied_by_policy', 'policy_failed'];
    expect([...seen, ...policyReasons].sort()).toEqual(Object.keys(WAG_REFUSAL_ACTORS).sort());
  });
});

describe('WAG JWT parsing', () => {
  it.each<[string, string, () => Promise<string>]>([
    [
      'alg none',
      'alg_not_allowed',
      async () => `${base64url(JSON.stringify(header({ alg: 'none' })))}.${base64url(JSON.stringify(claims()))}.`,
    ],
    [
      "HS256 keyed with the issuer's public key",
      'alg_not_allowed',
      async () =>
        new SignJWT(claims())
          .setProtectedHeader(header({ alg: 'HS256' }))
          .sign(new TextEncoder().encode(JSON.stringify(ecJwk))),
    ],
    ['crit: [exp]', 'malformed', () => signed(header({ crit: ['exp'] }), claims())],
    ['b64: false with crit: [b64]', 'malformed', () => signed(header({ b64: false, crit: ['b64'] }), claims())],
    [
      'a 5-part JWE',
      'malformed',
      async () => `${base64url(JSON.stringify(header({ alg: 'RSA-OAEP', enc: 'A256GCM' })))}.a.b.c.d`,
    ],
    ['a nested JWT', 'malformed', () => signed(header({ cty: 'JWT' }), claims())],
    ['keys from jku', 'malformed', () => signed(header({ jku: 'https://keys.example/jwks' }), claims())],
    ['keys from jwk', 'malformed', () => signed(header({ jwk: ecJwk }), claims())],
    ['keys from x5u', 'malformed', () => signed(header({ x5u: 'https://keys.example/cert' }), claims())],
    ['an assertion over 16,384 characters', 'malformed', () => grant({ padding: 'x'.repeat(16_384) })],
    ['two audiences', 'wrong_audience', () => grant({ aud: [AS, 'https://other.example'] })],
    ['an audience with a trailing slash', 'wrong_audience', () => grant({ aud: `${AS}/` })],
    ['an audience in capitals', 'wrong_audience', () => grant({ aud: AS.toUpperCase() })],
    ['an iss with a trailing slash', 'untrusted_issuer', () => grant({ iss: `${WIP}/` })],
    ['a sub that is a number', 'invalid_claim', () => grant({ sub: 123 })],
    ['an empty sub', 'invalid_claim', () => grant({ sub: '' })],
    ['an exp that is a string', 'invalid_claim', () => grant({ exp: String(NOW + 60) })],
  ])('refuses %s with %s', async (_case, reason, make) => {
    expect(await refusal(await make())).toBe(reason);
  });

  it('refuses an iss in another Unicode normalization than its entry', async () => {
    const issuers = [entry({ issuer: 'https://wip.example.com/café' })];
    expect(await refusal(await grant({ iss: 'https://wip.example.com/café' }), issuers)).toBe('untrusted_issuer');
  });

  it('refuses a key of another type, curve or algorithm than the header names', async () => {
    const rsa = await generateKeyPair('RS256');
    const rsAgainstEc = await new SignJWT(claims()).setProtectedHeader(header({ alg: 'RS256' })).sign(rsa.privateKey);
    expect(await refusal(rsAgainstEc)).not.toBeUndefined();

    const p384 = await generateKeyPair('ES384');
    const p384Entry = entry({ jwks: { keys: [await exportJWK(p384.publicKey)] } });
    expect(await refusal(await grant(), [p384Entry])).toBe('invalid_signature');

    const pss = await generateKeyPair('PS256', { extractable: true });
    const rsaJwk = { ...(await exportJWK(pss.publicKey)), alg: 'RS256' };
    const psAgainstRs = await new SignJWT(claims()).setProtectedHeader(header({ alg: 'PS256' })).sign(pss.privateKey);
    expect(await refusal(psAgainstRs, [entry({ jwks: { keys: [rsaJwk] } })])).toBe('alg_not_allowed');
  });

  it('accepts an assertion without kid when one key fits, and aud as a one-item array', async () => {
    expect(await refusal(await grant({ aud: [AS] }))).toBeUndefined();
  });
});
