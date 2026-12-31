import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import { JWT_BEARER_GRANT_TYPE } from '../../assertion-grants/assertion-grants.constants';
import type { AssertionGrantEntryFields, IdJagGrantEntry } from '../../assertion-grants/assertion-grants.types';
import { authOptionsSchema } from '../../options/schema';
import { assertionGrantsConfigSchema } from '../../options/shared.schemas';
import {
  ID_JAG_TOKEN_TYPE,
  ID_TOKEN_TYPE,
  IdJagError,
  IdJagVerifier,
  redeemsIdJags,
  TOKEN_EXCHANGE_GRANT_TYPE,
  type IdJagCheck,
} from '../id-jag';
import { redeemIdJag, requestIdJag, TokenEndpointError } from '../id-jag.client';
import { IdJagIssuers } from '../id-jag.entries';

const IDP = 'https://acme.idp.example';
const AS = 'https://auth.chat.example/';
const RESOURCE = 'https://mcp.chat.example/';

let key: CryptoKey;
let jwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  key = pair.privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: 'idp', alg: 'RS256' };
});

function idJag(claims: Record<string, unknown> = {}, typ = 'oauth-id-jag+jwt'): Promise<string> {
  return new SignJWT({ iss: IDP, sub: 'U1', aud: AS, jti: 'j1', client_id: 'agent', ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'idp', typ })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(key);
}

const entry = (fields: Partial<AssertionGrantEntryFields> = {}): AssertionGrantEntryFields => ({
  profile: 'id-jag',
  issuer: IDP,
  jwks: { keys: [jwk] },
  ...fields,
});

const check = (assertion: string, fields: Partial<IdJagCheck> = {}): IdJagCheck => ({
  assertion,
  audience: AS,
  clientId: 'agent',
  isThisResource: (r) => r === RESOURCE,
  ...fields,
});

async function refusalOf(verifier: IdJagVerifier, assertion: string, fields: Partial<IdJagCheck> = {}) {
  try {
    await verifier.verify(check(assertion, fields));
    return undefined;
  } catch (error) {
    return error instanceof IdJagError ? error.reason : String(error);
  }
}

const issuersOf = (issuers: AssertionGrantEntryFields[]) =>
  new IdJagIssuers({ issuers }, ({ issuer }) => `entry of ${issuer}`);
const verifierOf = (...issuers: AssertionGrantEntryFields[]) => new IdJagVerifier(issuersOf(issuers));

async function verify(assertion: string) {
  return verifierOf(entry()).verify(check(assertion));
}

async function refusal(assertion: string): Promise<string | undefined> {
  return refusalOf(verifierOf(entry()), assertion);
}

describe('IdJagVerifier', () => {
  it('returns the claims of a valid ID-JAG and its entry, with a resource naming this server', async () => {
    const verified = await verify(await idJag({ resource: [RESOURCE], scope: 'chat.read' }));
    expect(verified.claims).toMatchObject({ sub: 'U1', client_id: 'agent', scope: 'chat.read' });
    expect(verified.entry).toMatchObject({ profile: 'id-jag', issuer: IDP });
  });

  it.each([
    ['wrong_type', () => idJag({}, 'JWT')],
    ['untrusted_issuer', () => idJag({ iss: 'https://other.idp' })],
    ['wrong_audience', () => idJag({ aud: [AS, AS] })],
    ['client_mismatch', () => idJag({ client_id: 'other' })],
    ['missing_claim', () => idJag({ client_id: undefined })],
    ['wrong_resource', () => idJag({ resource: ['https://elsewhere/'] })],
    ['malformed', async () => 'not-a-jwt'],
  ])('refuses with %s', async (reason, make) => {
    expect(await refusal(await make())).toBe(reason);
  });

  it('names the subject after its entry prefix, and refuses one that looks like another entry or a workload', () => {
    const own = entry() as IdJagGrantEntry;
    const other = entry({ issuer: 'https://other.idp', subjectPrefix: 'other:' }) as IdJagGrantEntry;
    const verifier = verifierOf(own, other);

    expect(verifier.subjectOf(own, 'U1')).toBe('U1');
    expect(verifier.subjectOf(other, 'U1')).toBe('other:U1');
    expect(verifier.subjectOf(own, 'other:U1')).toBeUndefined();
    expect(verifier.subjectOf(own, 'wag:acme:a1')).toBeUndefined();
  });

  it('verifies one issuer under two profiles only under its id-jag keys, and gives it its own prefix', async () => {
    const workloadPair = await generateKeyPair('RS256');
    const workloadJwk = { ...(await exportJWK(workloadPair.publicKey)), kid: 'idp', alg: 'RS256' };
    const verifier = verifierOf(entry({ subjectPrefix: 'acme:' }), {
      profile: 'wag',
      id: 'acme-agents',
      issuer: IDP,
      jwks: { keys: [workloadJwk] },
    });

    const verified = await verifier.verify(check(await idJag()));
    expect(verifier.subjectOf(verified.entry, verified.claims.sub)).toBe('acme:U1');
    const signedByWorkloadKey = await new SignJWT({ iss: IDP, sub: 'U1', aud: AS, jti: 'j', client_id: 'agent' })
      .setProtectedHeader({ alg: 'RS256', kid: 'idp', typ: 'oauth-id-jag+jwt' })
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(workloadPair.privateKey);
    expect(await refusalOf(verifier, signedByWorkloadKey)).toBe('invalid_signature');
  });

  it('refuses an issuer with two id-jag entries rather than pick one', async () => {
    const verifier = verifierOf(entry(), entry({ subjectPrefix: 'b:' }));
    expect(await refusalOf(verifier, await idJag())).toBe('untrusted_issuer');
  });

  describe('tenant', () => {
    const OTHER = 'https://other.idp';

    async function tenantRefusal(issuers: AssertionGrantEntryFields[], claims: Record<string, unknown>) {
      return refusalOf(new IdJagVerifier(issuersOf(issuers)), await idJag(claims), { isThisResource: () => true });
    }

    it('needs no list for an issuer whose ID-JAG names no tenant', async () => {
      expect(await tenantRefusal([entry()], {})).toBeUndefined();
      expect(await tenantRefusal([entry({ tenants: [] })], {})).toBeUndefined();
    });

    it('lets an issuer name only the tenants it lists', async () => {
      const issuers = [entry({ tenants: ['acme'] })];

      expect(await tenantRefusal(issuers, { tenant: 'acme' })).toBeUndefined();
      expect(await tenantRefusal(issuers, { tenant: 'globex' })).toBe('wrong_tenant');
    });

    it('refuses a tenant from an issuer that lists none when there are several issuers', async () => {
      const issuers = [entry({ tenants: ['acme'] }), entry({ issuer: OTHER, subjectPrefix: 'other:' })];

      expect(await tenantRefusal(issuers, { tenant: 'acme' })).toBeUndefined();
      expect(await tenantRefusal(issuers, { iss: OTHER, tenant: 'acme' })).toBe('wrong_tenant');
      expect(await tenantRefusal(issuers, { iss: OTHER, tenant: 'other-tenant' })).toBe('wrong_tenant');
      expect(await tenantRefusal(issuers, { iss: OTHER })).toBeUndefined();
    });

    it.each([
      ['a number', 42],
      ['an empty string', ''],
      ['an object', { id: 'acme' }],
    ])('refuses a tenant that is %s', async (_case, tenant) => {
      expect(await tenantRefusal([entry()], { tenant })).toBe('wrong_tenant');
    });
  });
});

describe('IdJagVerifier with discovery', () => {
  const issuer = 'https://auth.idp.example/issuers/ws_1';
  const DISCOVERY = { jwks: undefined, discovery: true, issuer };

  /** A verifier whose provider answers `documents` by URL, and what it was asked for. */
  function discovering(documents: Record<string, unknown>, configured = DISCOVERY) {
    const requested: string[] = [];
    const verifier = new IdJagVerifier(issuersOf([entry(configured)]), {
      resolveHost: async () => ({ allowed: true, reason: '', addresses: [{ address: '203.0.113.7', family: 4 }] }),
      fetchFor: () => async (url: string | URL | Request) => {
        requested.push(String(url));
        const document = documents[String(url)];
        return document === undefined ? new Response('no', { status: 404 }) : Response.json(document);
      },
    });
    return { verifier, requested };
  }

  it("verifies under the keys the issuer's own metadata names", async () => {
    const { verifier } = discovering({
      [`${issuer}/.well-known/openid-configuration`]: { issuer, jwks_uri: 'https://auth.idp.example/jwks.json' },
      'https://auth.idp.example/jwks.json': { keys: [jwk] },
    });

    expect(await refusalOf(verifier, await idJag({ iss: issuer }))).toBeUndefined();
  });

  it('refuses metadata of another issuer, and says so in the log only', async () => {
    const { verifier } = discovering({
      [`${issuer}/.well-known/openid-configuration`]: { issuer: IDP, jwks_uri: 'https://auth.idp.example/jwks.json' },
      'https://auth.idp.example/jwks.json': { keys: [jwk] },
    });

    const failure = verifier.verify(check(await idJag({ iss: issuer })));

    await expect(failure).rejects.toMatchObject({
      reason: 'key_fetch_failed',
      message: 'The identity assertion was refused',
    });
  });

  it('reads keys on this machine only for an entry whose issuer is there', async () => {
    const local = 'http://127.0.0.1:4000';
    const keys = { [`${local}/jwks.json`]: { keys: [jwk] } };
    const metadataOf = (name: string) => ({
      [`${name}/.well-known/openid-configuration`]: { issuer: name, jwks_uri: `${local}/jwks.json` },
    });

    const onThisMachine = discovering({ ...metadataOf(local), ...keys }, { ...DISCOVERY, issuer: local });
    expect(await refusalOf(onThisMachine.verifier, await idJag({ iss: local }))).toBeUndefined();

    const elsewhere = discovering({ ...metadataOf(issuer), ...keys });
    expect(await refusalOf(elsewhere.verifier, await idJag({ iss: issuer }))).toBe('key_fetch_failed');
    expect(elsewhere.requested).not.toContain(`${local}/jwks.json`);
  });

  it('reads keys on this machine however the scheme of their address is written', async () => {
    const asked: string[] = [];
    const verifier = new IdJagVerifier(
      issuersOf([entry({ jwks: undefined, jwksUri: 'HTTP://127.0.0.1:4000/jwks.json', issuer })]),
      {
        fetchFor: () => async (url: string | URL | Request) => {
          asked.push(String(url));
          return Response.json({ keys: [jwk] });
        },
      },
    );

    expect(await refusalOf(verifier, await idJag({ iss: issuer }))).toBeUndefined();
    expect(asked).toHaveLength(1);
  });

  it('asks for nothing for an ID-JAG of another issuer', async () => {
    const { verifier, requested } = discovering({});
    expect(await refusalOf(verifier, await idJag({ iss: 'https://evil.example' }))).toBe('untrusted_issuer');
    expect(requested).toEqual([]);
  });
});

describe('redeemsIdJags', () => {
  it('is true with an id-jag entry and false with wag entries only or none', () => {
    const idJag: AssertionGrantEntryFields = { profile: 'id-jag', issuer: 'https://idp.example', jwks: { keys: [] } };
    const wag: AssertionGrantEntryFields = { profile: 'wag', issuer: 'https://wip.example', jwks: { keys: [] } };

    expect(redeemsIdJags([wag, idJag])).toBe(true);
    expect(redeemsIdJags([wag])).toBe(false);
    expect(redeemsIdJags([])).toBe(false);
  });
});

describe('ID-JAG JWT parsing', () => {
  const TABLE_IDP = 'https://idp.example';
  const TABLE_AS = 'https://as.example';
  let ecKey: CryptoKey;
  let ecJwk: JWK;

  beforeAll(async () => {
    const pair = await generateKeyPair('ES256', { extractable: true });
    ecKey = pair.privateKey;
    ecJwk = { ...(await exportJWK(pair.publicKey)), alg: 'ES256' };
  });

  const base64url = (text: string) => Buffer.from(text).toString('base64url');
  const claims = (overrides: Record<string, unknown> = {}) => ({
    iss: TABLE_IDP,
    sub: 'U1',
    aud: TABLE_AS,
    jti: 'j1',
    client_id: 'agent',
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 300,
    ...overrides,
  });
  const header = (overrides: Record<string, unknown> = {}) => ({ alg: 'ES256', typ: 'oauth-id-jag+jwt', ...overrides });

  /** An ES256 JWS over any header and payload text, signed with the issuer's key. */
  async function signed(protectedHeader: Record<string, unknown>, payload: string | Record<string, unknown>) {
    const input = `${base64url(JSON.stringify(protectedHeader))}.${base64url(typeof payload === 'string' ? payload : JSON.stringify(payload))}`;
    const signature = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      ecKey,
      new TextEncoder().encode(input),
    );
    return `${input}.${Buffer.from(signature).toString('base64url')}`;
  }

  async function tableRefusal(assertion: string, keys: JWK[] = [ecJwk]) {
    const verifier = verifierOf(entry({ issuer: TABLE_IDP, jwks: { keys } }));
    return refusalOf(verifier, assertion, { audience: TABLE_AS });
  }

  it.each([
    [
      'alg none',
      'unsupported_algorithm',
      async () => `${base64url(JSON.stringify(header({ alg: 'none' })))}.${base64url(JSON.stringify(claims()))}.`,
    ],
    [
      "HS256 keyed with the issuer's public key",
      'unsupported_algorithm',
      async () =>
        new SignJWT(claims())
          .setProtectedHeader(header({ alg: 'HS256' }))
          .sign(new TextEncoder().encode(JSON.stringify(ecJwk))),
    ],
    ['crit: [exp]', 'unsupported_header', () => signed(header({ crit: ['exp'] }), claims())],
    [
      'b64: false with crit: [b64]',
      'unsupported_header',
      () => signed(header({ b64: false, crit: ['b64'] }), claims()),
    ],
    [
      'a 5-part JWE',
      'malformed',
      async () => `${base64url(JSON.stringify(header({ alg: 'RSA-OAEP', enc: 'A256GCM' })))}.a.b.c.d`,
    ],
    ['a nested JWT', 'unsupported_header', () => signed(header({ cty: 'JWT' }), claims())],
    ['keys from jku', 'unsupported_header', () => signed(header({ jku: 'https://attacker.example/jwks' }), claims())],
    ['keys from jwk', 'unsupported_header', () => signed(header({ jwk: ecJwk }), claims())],
    ['keys from x5u', 'unsupported_header', () => signed(header({ x5u: 'https://attacker.example/cert' }), claims())],
    [
      'an assertion over 16,384 characters',
      'malformed',
      () => signed(header(), claims({ padding: 'x'.repeat(16_384) })),
    ],
    ['two audiences', 'wrong_audience', () => signed(header(), claims({ aud: [TABLE_AS, 'https://other.example'] }))],
    ['an audience with a trailing slash', 'wrong_audience', () => signed(header(), claims({ aud: `${TABLE_AS}/` }))],
    ['an audience in capitals', 'wrong_audience', () => signed(header(), claims({ aud: TABLE_AS.toUpperCase() }))],
    ['an iss with a trailing slash', 'untrusted_issuer', () => signed(header(), claims({ iss: `${TABLE_IDP}/` }))],
    ['a sub that is a number', 'missing_claim', () => signed(header(), claims({ sub: 123 }))],
    ['an empty sub', 'missing_claim', () => signed(header(), claims({ sub: '' }))],
    [
      'an exp that is a string',
      'missing_claim',
      () => signed(header(), claims({ exp: String(Math.floor(Date.now() / 1000) + 300) })),
    ],
  ])('refuses %s with %s', async (_case, reason, make) => {
    expect(await tableRefusal(await make())).toBe(reason);
  });

  it('refuses an iss in another Unicode normalization than its entry', async () => {
    const verifier = verifierOf(entry({ issuer: 'https://idp.example/caf\u00e9', jwks: { keys: [ecJwk] } }));
    const assertion = await signed(header(), claims({ iss: 'https://idp.example/cafe\u0301' }));
    expect(await refusalOf(verifier, assertion, { audience: TABLE_AS })).toBe('untrusted_issuer');
  });

  it('refuses a key of another type, curve or algorithm than the header names', async () => {
    const rsa = await generateKeyPair('RS256');
    const rsAgainstEc = await new SignJWT(claims()).setProtectedHeader(header({ alg: 'RS256' })).sign(rsa.privateKey);
    expect(await tableRefusal(rsAgainstEc)).toBe('invalid_signature');

    const p384 = await generateKeyPair('ES384');
    expect(await tableRefusal(await signed(header(), claims()), [await exportJWK(p384.publicKey)])).toBe(
      'invalid_signature',
    );

    const pss = await generateKeyPair('PS256', { extractable: true });
    const rsaJwk = { ...(await exportJWK(pss.publicKey)), alg: 'RS256' };
    const psAgainstRs = await new SignJWT(claims()).setProtectedHeader(header({ alg: 'PS256' })).sign(pss.privateKey);
    expect(await tableRefusal(psAgainstRs, [rsaJwk])).toBe('invalid_signature');
  });

  it('accepts an assertion without kid when one key fits, and aud as a one-item array', async () => {
    expect(await tableRefusal(await signed(header(), claims({ aud: [TABLE_AS] })))).toBeUndefined();
  });

  it('resolves duplicate tenant members to the same entry before and after verification, or refuses them', async () => {
    const verifier = verifierOf(entry({ issuer: TABLE_IDP, jwks: { keys: [ecJwk] }, tenants: ['acme'] }));
    const body = JSON.stringify(claims()).slice(0, -1);
    const lastIsListed = await signed(header(), `${body},"tenant":"globex","tenant":"acme"}`);
    const lastIsNot = await signed(header(), `${body},"tenant":"acme","tenant":"globex"}`);

    const verified = await verifier.verify(check(lastIsListed, { audience: TABLE_AS }));
    expect(verified.claims.tenant).toBe('acme');
    expect(await refusalOf(verifier, lastIsNot, { audience: TABLE_AS })).toBe('wrong_tenant');
  });
});

describe('auth.assertionGrants options', () => {
  const keys = { keys: [{ kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }] };
  const parse = (issuers: Array<Record<string, unknown>>) =>
    assertionGrantsConfigSchema.safeParse({
      issuers: issuers.map((issuer) => ({ profile: 'id-jag', ...issuer })),
    });
  const messagesOf = (result: { error?: { issues: Array<{ message: string }> } }) =>
    (result.error?.issues ?? []).map((issue) => issue.message).join('; ');

  it('gives two aud_tenant values one tenant only with resolvePerson', () => {
    const issuers = [{ profile: 'id-jag', issuer: IDP, jwks: keys, audTenants: { a: 'acme', b: 'acme' } }];

    const alone = assertionGrantsConfigSchema.safeParse({ issuers });
    expect(messagesOf(alone)).toContain("audTenants gives tenant 'acme' to several aud_tenant values");
    expect(messagesOf(alone)).toContain('resolvePerson');
    expect(assertionGrantsConfigSchema.safeParse({ issuers, resolvePerson: () => false }).success).toBe(true);
    expect(parse([{ issuer: IDP, jwks: keys, audTenants: { a: 'acme', b: 'globex' } }]).success).toBe(true);
  });

  it('takes samlIssuer with resolvePerson, for people of the provider, and for one organization', () => {
    const entry = { profile: 'id-jag', issuer: IDP, jwks: keys, samlIssuer: 'https://saml.acme.example' };
    const other = { ...entry, issuer: 'https://other.idp.example', subjectPrefix: 'other:' };
    const problemsOf = (issuers: unknown[], rest: Record<string, unknown> = { resolvePerson: () => false }) =>
      messagesOf(assertionGrantsConfigSchema.safeParse({ issuers, ...rest }));

    expect(problemsOf([entry])).toBe('');
    expect(problemsOf([entry], {})).toContain('samlIssuer needs auth.assertionGrants.resolvePerson');
    expect(problemsOf([{ ...entry, subjects: 'server' }])).toContain("samlIssuer and subjects: 'server' contradict");
    expect(problemsOf([entry, other])).toContain("samlIssuer 'https://saml.acme.example' is set by both");
    expect(problemsOf([entry, other].map((each) => ({ ...each, organization: 'acme' })))).toBe('');
  });

  it('needs a profile on every entry', () => {
    const result = assertionGrantsConfigSchema.safeParse({ issuers: [{ issuer: IDP, jwks: keys }] });
    expect(result.success).toBe(false);
    expect(messagesOf(result)).toContain("need a profile: 'id-jag'");
  });

  it('refuses auth.idJag by name, and auth.assertionGrants outside local and remote mode', () => {
    const idJagConfig = { issuers: [{ issuer: IDP, jwks: keys }] };
    const leftover = authOptionsSchema.safeParse({ mode: 'local', idJag: idJagConfig });
    expect(leftover.success).toBe(false);
    expect(JSON.stringify(leftover.error?.issues)).toContain(
      "auth.idJag was replaced by auth.assertionGrants.issuers with profile: 'id-jag'",
    );

    const assertionGrants = { issuers: [{ profile: 'id-jag', issuer: IDP, jwks: keys }] };
    expect(authOptionsSchema.safeParse({ mode: 'local', assertionGrants }).success).toBe(true);
    const transparent = authOptionsSchema.safeParse({
      mode: 'transparent',
      provider: 'https://upstream.example',
      assertionGrants,
    });
    expect(transparent.success).toBe(false);
    expect(JSON.stringify(transparent.error?.issues)).toContain('transparent-mode assertion grants recipe');
    expect(authOptionsSchema.safeParse({ mode: 'public', assertionGrants }).success).toBe(false);
  });

  it.each([
    { mode: 'public' },
    { mode: 'static', tokens: ['static-test-value'] },
    { mode: 'transparent', provider: 'https://upstream.example' },
  ])('refuses auth.idJag by name in $mode mode', (modeOptions) => {
    const leftover = authOptionsSchema.safeParse({ ...modeOptions, idJag: { issuers: [{ issuer: IDP, jwks: keys }] } });
    expect(leftover.success).toBe(false);
    expect(JSON.stringify(leftover.error?.issues)).toContain(
      "auth.idJag was replaced by auth.assertionGrants.issuers with profile: 'id-jag'",
    );
  });

  it('takes entry ids of a-z, 0-9 and -', () => {
    expect(parse([{ id: 'acme-idp', issuer: IDP, jwks: keys }]).success).toBe(true);
    expect(parse([{ id: 'Acme', issuer: IDP, jwks: keys }]).success).toBe(false);
    expect(
      parse([
        { id: 'a', issuer: IDP, jwks: keys, subjectPrefix: 'acme:' },
        { id: 'a', issuer: 'https://other.idp', jwks: keys, subjectPrefix: 'other:' },
      ]).success,
    ).toBe(false);
  });

  it('takes remote keys only over https, or http on a loopback host', () => {
    expect(parse([{ issuer: IDP, jwksUri: 'https://acme.idp.example/keys' }]).success).toBe(true);
    expect(parse([{ issuer: IDP, jwksUri: 'http://127.0.0.1:4000/keys' }]).success).toBe(true);
    expect(parse([{ issuer: IDP, jwksUri: 'http://acme.idp.example/keys' }]).success).toBe(false);
  });

  it('keeps the subjects of several issuers apart, and out of the reserved namespaces', () => {
    const second = { issuer: 'https://other.idp', jwks: keys };
    expect(parse([{ issuer: IDP, jwks: keys }]).success).toBe(true);
    expect(
      parse([
        { issuer: IDP, jwks: keys },
        { ...second, subjectPrefix: 'other:' },
      ]).success,
    ).toBe(true);
    expect(parse([{ issuer: IDP, jwks: keys }, second]).success).toBe(false);
    expect(parse([{ issuer: IDP, jwks: keys, subjectPrefix: '' }, second]).success).toBe(false);
    expect(
      parse([
        { issuer: IDP, jwks: keys, subjectPrefix: 'a:' },
        { ...second, subjectPrefix: 'a:' },
      ]).success,
    ).toBe(false);
    expect(
      parse([
        { issuer: IDP, jwks: keys, subjectPrefix: 'a:' },
        { ...second, subjectPrefix: 'a:b:' },
      ]).success,
    ).toBe(false);
    expect(parse([{ issuer: IDP, jwks: keys, subjectPrefix: 'cli' }]).success).toBe(false);
    expect(parse([{ issuer: IDP, jwks: keys, subjectPrefix: 'wag:x:' }]).success).toBe(false);
  });

  it('refuses two entries on one issuer with different key sources', () => {
    const result = parse([
      { issuer: IDP, jwks: keys },
      { issuer: IDP, jwksUri: 'https://acme.idp.example/keys', subjectPrefix: 'b:' },
    ]);
    expect(result.success).toBe(false);
    expect(messagesOf(result)).toMatch(/share issuer|more than one id-jag entry/);
  });

  it('takes one key source: jwks, jwksUri or discovery', () => {
    expect(parse([{ issuer: IDP, discovery: true }]).success).toBe(true);
    expect(parse([{ issuer: 'http://127.0.0.1:4000', discovery: true }]).success).toBe(true);
    expect(messagesOf(parse([{ issuer: IDP }]))).toContain('need jwks, jwksUri or discovery: true');
    expect(messagesOf(parse([{ issuer: IDP, discovery: true, jwks: keys }]))).toContain('leave out jwks and jwksUri');
    expect(messagesOf(parse([{ issuer: 'http://acme.idp.example', discovery: true }]))).toContain(
      'needs an https issuer',
    );
  });

  it('takes one way to choose a tenant: tenant, audTenants or tenants', () => {
    const one = { issuer: IDP, jwks: keys };
    expect(parse([{ ...one, tenant: 'acme' }]).success).toBe(true);
    expect(parse([{ ...one, audTenants: { 'ws-1': 'acme' } }]).success).toBe(true);
    expect(messagesOf(parse([{ ...one, tenant: 'acme', tenants: ['acme'] }]))).toContain(
      'tenant and tenants contradict each other',
    );
    expect(messagesOf(parse([{ ...one, tenant: 'acme', audTenants: { a: 'b' } }]))).toContain(
      'tenant and audTenants contradict each other',
    );
    expect(messagesOf(parse([{ ...one, audTenants: {} }]))).toContain('at least one aud_tenant value');
    expect(messagesOf(parse([{ ...one, audTenants: { 'ws-1': '' } }]))).toContain('must not be empty');
  });

  it('takes token and ID-JAG lifetimes up to an hour', () => {
    const one = { issuer: IDP, jwks: keys };
    expect(parse([{ ...one, accessTokenTtlSeconds: 3600, maxAssertionLifetimeSeconds: 3600 }]).success).toBe(true);
    expect(parse([{ ...one, accessTokenTtlSeconds: 3601 }]).success).toBe(false);
    expect(parse([{ ...one, maxAssertionLifetimeSeconds: 3601 }]).success).toBe(false);
    expect(parse([{ ...one, maxAssertionLifetimeSeconds: 0 }]).success).toBe(false);
  });

  it('keeps the tenants of several issuers apart', () => {
    const second = { issuer: 'https://other.idp', jwks: keys, subjectPrefix: 'other:' };
    expect(
      parse([
        { issuer: IDP, jwks: keys, tenants: ['acme'] },
        { ...second, tenants: ['globex'] },
      ]).success,
    ).toBe(true);
    expect(
      parse([
        { issuer: IDP, jwks: keys, tenants: ['acme'] },
        { ...second, tenants: ['acme'] },
      ]).success,
    ).toBe(false);
    expect(parse([{ issuer: IDP, jwks: keys, tenants: [''] }]).success).toBe(false);
  });
});

describe('ID-JAG client', () => {
  function fakeFetch(status: number, answer: Record<string, unknown>) {
    return jest.fn(async () => new Response(JSON.stringify(answer), { status }));
  }

  it('requests an ID-JAG with a token exchange at the identity provider', async () => {
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const claims = { aud: AS, resource: RESOURCE, exp: Math.floor(Date.now() / 1000) + 300 };
    const jag = `${part({ alg: 'ES256', typ: 'oauth-id-jag+jwt' })}.${part(claims)}.sig`;
    const fetchMock = fakeFetch(200, { access_token: jag, token_type: 'N_A', issued_token_type: ID_JAG_TOKEN_TYPE });

    const answer = await requestIdJag({
      tokenEndpoint: `${IDP}/oauth2/token`,
      clientId: 'chat-client',
      clientSecret: 'shh',
      idToken: 'id-token',
      audience: AS,
      resource: RESOURCE,
      scope: 'chat.read',
      fetch: fetchMock,
    });

    expect(answer.access_token).toBe(jag);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${IDP}/oauth2/token`);
    expect((init.headers as Record<string, string>)['authorization']).toBe(`Basic ${btoa('chat-client:shh')}`);
    expect(Object.fromEntries(init.body as URLSearchParams)).toEqual({
      grant_type: TOKEN_EXCHANGE_GRANT_TYPE,
      requested_token_type: ID_JAG_TOKEN_TYPE,
      audience: AS,
      resource: RESOURCE,
      scope: 'chat.read',
      subject_token: 'id-token',
      subject_token_type: ID_TOKEN_TYPE,
    });
  });

  it('redeems an ID-JAG as a public client, with extra headers', async () => {
    const fetchMock = fakeFetch(200, { access_token: 'at', token_type: 'Bearer' });

    await redeemIdJag({
      tokenEndpoint: `${AS}oauth/token`,
      clientId: 'agent',
      assertion: 'jag',
      resource: RESOURCE,
      headers: { dpop: 'proof' },
      fetch: fetchMock,
    });

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>)['dpop']).toBe('proof');
    expect(Object.fromEntries(init.body as URLSearchParams)).toEqual({
      grant_type: JWT_BEARER_GRANT_TYPE,
      assertion: 'jag',
      resource: RESOURCE,
      client_id: 'agent',
    });
  });

  it('refuses an http token endpoint off this machine before sending anything', async () => {
    const fetchMock = fakeFetch(200, { access_token: 'jag', token_type: 'N_A' });

    const failure = requestIdJag({
      tokenEndpoint: 'http://acme.idp.example/oauth2/token',
      clientId: 'chat-client',
      clientSecret: 'shh',
      idToken: 'id-token',
      audience: AS,
      fetch: fetchMock,
    });

    await expect(failure).rejects.toThrow(/is not an https URL/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts an http token endpoint on a loopback host, and never follows a redirect', async () => {
    const fetchMock = fakeFetch(200, { access_token: 'at', token_type: 'Bearer' });

    await redeemIdJag({
      tokenEndpoint: 'http://127.0.0.1:4000/token',
      clientId: 'agent',
      assertion: 'jag',
      fetch: fetchMock,
    });

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.redirect).toBe('manual');

    const redirected = redeemIdJag({
      tokenEndpoint: 'http://127.0.0.1:4000/token',
      clientId: 'agent',
      assertion: 'jag',
      fetch: fakeFetch(307, {}),
    });
    await expect(redirected).rejects.toThrow('redirect (HTTP 307), which is not followed');
  });

  it('throws the OAuth error a token endpoint answers', async () => {
    const failure = redeemIdJag({
      tokenEndpoint: `${AS}oauth/token`,
      clientId: 'agent',
      assertion: 'jag',
      fetch: fakeFetch(400, { error: 'invalid_grant', error_description: 'expired' }),
    });

    await expect(failure).rejects.toBeInstanceOf(TokenEndpointError);
    await expect(failure).rejects.toMatchObject({ status: 400, error: 'invalid_grant', errorDescription: 'expired' });
  });
});
