import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import { MemoryStorageAdapter } from '@frontmcp/utils';

import type {
  AssertionGrantsOptions,
  IdJagGrantEntry,
  IdJagResolvedEntry,
} from '../../assertion-grants/assertion-grants.types';
import type { WagStore } from '../../assertion-grants/wag/wag.store';
import type { AuthLogger } from '../../common/auth-logger.interface';
import { IdJagIssuers } from '../id-jag.entries';
import {
  IdJagRedeemer,
  type IdJagClientCheck,
  type IdJagRedeemerDeps,
  type IdJagRedeemerOptions,
  type IdJagRedemptionRequest,
} from '../id-jag.redeemer';

const IDP = 'https://acme.idp.example';
const AS = 'https://chat.example.com';
const NOW = 1_800_000_000;
const JWT_BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer';

let key: CryptoKey;
let jwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  key = pair.privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: 'idp', alg: 'RS256' };
});

/** An ID-JAG issued at the test's time, living five minutes. */
function idJag(claims: Record<string, unknown> = {}): Promise<string> {
  return new SignJWT({
    iss: IDP,
    sub: 'U1',
    aud: AS,
    jti: 'j1',
    client_id: 'agent',
    scope: 'read write admin',
    iat: NOW,
    exp: NOW + 300,
    ...claims,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'idp', typ: 'oauth-id-jag+jwt' })
    .sign(key);
}

/** A confidential client registered here, which authenticates. */
const registered: IdJagClientCheck = {
  readsDocument: false,
  presentsCredentials: true,
  authenticate: async () => ({ authenticated: true }),
};
/** A client registered here that has no credentials. */
const publicClient: IdJagClientCheck = {
  readsDocument: false,
  presentsCredentials: false,
  authenticate: async () => ({ authenticated: false }),
};

interface Setup {
  entry?: Partial<IdJagGrantEntry>;
  options?: Partial<IdJagRedeemerOptions>;
  grants?: Partial<AssertionGrantsOptions>;
  deps?: Partial<IdJagRedeemerDeps>;
  clock?: { seconds: number };
}

async function memory(): Promise<MemoryStorageAdapter> {
  const store = new MemoryStorageAdapter();
  await store.connect();
  return store;
}

async function setup({ entry, options, grants, deps, clock = { seconds: NOW } }: Setup = {}) {
  const lines: Array<{ level: string; args: unknown[] }> = [];
  const capture =
    (level: string) =>
    (...args: unknown[]) =>
      void lines.push({ level, args });
  const logger: AuthLogger = {
    info: capture('info'),
    warn: capture('warn'),
    error: capture('error'),
    debug: capture('debug'),
  };
  const signed: Array<Record<string, unknown>> = [];
  const store = await memory();
  const allGrants: AssertionGrantsOptions = {
    issuers: [{ profile: 'id-jag', issuer: IDP, jwks: { keys: [jwk] }, ...entry }],
    ...grants,
  };
  const now = () => clock.seconds * 1000;
  const redeemer = new IdJagRedeemer(
    {
      grants: allGrants,
      allowedScopes: ['read', 'write'],
      incrementalAuth: false,
      ...options,
    },
    {
      logger,
      store: async () => store,
      sign: async (claims) => {
        signed.push(claims);
        return 'signed-token';
      },
      issuers: new IdJagIssuers(allGrants, ({ issuer }) => `entry of ${issuer}`, { now, logger }),
      issuingServer: { frontmcp_server: 'chat' },
      isReservedSubject: (subject) => subject.startsWith('wag:') || subject.startsWith('client:'),
      now,
      ...deps,
    },
  );
  return { redeemer, lines, signed, store, clock };
}

const request = (assertion: string, fields: Partial<IdJagRedemptionRequest> = {}): IdJagRedemptionRequest => ({
  assertion,
  clientId: 'agent',
  requestedScopes: [],
  isThisResource: (resource) => resource === AS || resource === `${AS}/`,
  issuer: AS,
  audience: AS,
  ...fields,
});

const NEUTRAL = { error: 'invalid_grant', error_description: 'The identity assertion was refused' };
const reasonIn = (lines: Array<{ level: string; args: unknown[] }>) =>
  lines
    .map((line) => /^Identity assertion refused at token endpoint: (.+)$/.exec(String(line.args[0]))?.[1])
    .find((reason) => reason !== undefined);

describe('IdJagRedeemer', () => {
  it('issues a token for the person, tied to the entry it was issued under', async () => {
    const { redeemer, signed } = await setup({ entry: { subjectPrefix: 'acme:' } });

    const answer = await redeemer.redeem(
      request(await idJag({ email: 'dana@acme.example', email_verified: true, name: 'Dana' })),
      registered,
    );

    expect(answer).toEqual({
      access_token: 'signed-token',
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'read write',
      resource: AS,
    });
    expect(signed).toEqual([
      {
        sub: 'acme:U1',
        sub_id: { format: 'iss_sub', iss: IDP, sub: 'acme:U1' },
        client_id: 'agent',
        gty: JWT_BEARER,
        id_jag: { iss: IDP, entry: expect.any(String) },
        scope: 'read write',
        email: 'dana@acme.example',
        name: 'Dana',
        frontmcp_server: 'chat',
        iss: AS,
        aud: AS,
        iat: NOW,
        exp: NOW + 3600,
        jti: expect.any(String),
      },
    ]);
  });

  describe('claims', () => {
    const SIGN_IN = { acr: 'urn:acme:gold', amr: ['mfa', 'hwk'], auth_time: NOW - 60 };
    const ACTOR = { sub: 'agent-1', iss: 'https://agents.example', name: 'Agent' };

    it('names in its answer the resource the token is for, whether the ID-JAG names one or not', async () => {
      const { redeemer } = await setup();
      for (const claims of [{ jti: 'a' }, { jti: 'b', resource: `${AS}/` }, { jti: 'c', resource: [AS] }]) {
        expect(await redeemer.redeem(request(await idJag(claims)), registered)).toMatchObject({ resource: AS });
      }
    });

    it('puts how the provider signed the person in, and who acts for them, in the token', async () => {
      const { redeemer, signed } = await setup({ entry: { subjectPrefix: 'acme:' } });

      await redeemer.redeem(request(await idJag({ ...SIGN_IN, act: ACTOR })), registered);

      expect(signed[0]).toMatchObject({
        ...SIGN_IN,
        act: { sub: 'agent-1', iss: 'https://agents.example' },
        sub: 'acme:U1',
        sub_id: { format: 'iss_sub', iss: IDP, sub: 'acme:U1' },
      });
      expect(signed[0]['act']).not.toHaveProperty('name');
    });

    it.each<[string, Record<string, unknown>]>([
      ['an acr that is a number', { acr: 2 }],
      ['an amr that is one text', { amr: 'mfa' }],
      ['an actor without a subject', { act: {} }],
    ])('refuses %s with the neutral text, names the claim in the log and uses up nothing', async (_case, claims) => {
      const { redeemer, signed, lines } = await setup();

      expect(await redeemer.redeem(request(await idJag({ jti: 'same', ...claims })), registered)).toEqual(NEUTRAL);

      expect(reasonIn(lines)).toBe('invalid_claim');
      expect(JSON.stringify(lines)).toContain(`'${Object.keys(claims)[0]}'`);
      expect(signed).toEqual([]);
      expect(await redeemer.redeem(request(await idJag({ jti: 'same' })), registered)).toHaveProperty('access_token');
    });

    it('ignores a sub_id without samlIssuer, and never puts it in the token', async () => {
      const { redeemer, signed } = await setup();
      const claims = { sub_id: { format: 'iss_sub', iss: 'https://login.example.com', sub: 'user-7' } };

      await redeemer.redeem(request(await idJag(claims)), registered);

      expect(signed[0]['sub_id']).toEqual({ format: 'iss_sub', iss: IDP, sub: 'U1' });
    });
  });

  describe('single use', () => {
    it('redeems an ID-JAG once, and answers its second use with the neutral text', async () => {
      const { redeemer, lines, signed } = await setup();
      const assertion = await idJag();

      expect(await redeemer.redeem(request(assertion), registered)).toMatchObject({ access_token: 'signed-token' });
      expect(await redeemer.redeem(request(assertion), registered)).toEqual(NEUTRAL);
      expect(reasonIn(lines)).toBe('already_used');
      expect(signed).toHaveLength(1);
    });

    it('redeems one of several concurrent requests with the same ID-JAG', async () => {
      const { redeemer, signed } = await setup();
      const assertion = await idJag();

      await Promise.all(Array.from({ length: 8 }, () => redeemer.redeem(request(assertion), registered)));

      expect(signed).toHaveLength(1);
    });

    it('tells an ID-JAG by its issuer and jti, whatever else it says', async () => {
      const { redeemer } = await setup();

      await redeemer.redeem(request(await idJag({ jti: 'same', sub: 'U1' })), registered);

      expect(await redeemer.redeem(request(await idJag({ jti: 'same', sub: 'U2' })), registered)).toEqual(NEUTRAL);
      expect(await redeemer.redeem(request(await idJag({ jti: 'other' })), registered)).toHaveProperty('access_token');
    });

    it('takes one jti from two issuers', async () => {
      const OTHER = 'https://other.idp.example';
      const issuers: AssertionGrantsOptions['issuers'] = [
        { profile: 'id-jag', issuer: IDP, jwks: { keys: [jwk] } },
        { profile: 'id-jag', issuer: OTHER, jwks: { keys: [jwk] }, subjectPrefix: 'other:' },
      ];
      const { redeemer } = await setup({ grants: { issuers } });

      expect(await redeemer.redeem(request(await idJag()), registered)).toHaveProperty('access_token');
      expect(await redeemer.redeem(request(await idJag({ iss: OTHER })), registered)).toHaveProperty('access_token');
    });

    it('uses up nothing when a check refuses the ID-JAG', async () => {
      const { redeemer } = await setup();
      const assertion = await idJag();

      const wrongTarget = request(assertion, { resource: 'https://elsewhere.example' });
      expect(await redeemer.redeem(wrongTarget, registered)).toMatchObject({ error: 'invalid_target' });
      expect(await redeemer.redeem(request(assertion, { issuer: 'https://other-as.example' }), registered)).toEqual({
        error: 'invalid_grant',
        error_description: 'The identity assertion was refused: wrong_audience',
      });

      expect(await redeemer.redeem(request(assertion), registered)).toHaveProperty('access_token');
    });

    it('keeps the record until the ID-JAG expired for an instance whose clock is behind', async () => {
      const store = await memory();
      const setIfAbsent = jest.spyOn(store, 'setIfAbsent');
      const { redeemer } = await setup({ deps: { store: async () => store } });

      await redeemer.redeem(request(await idJag()), registered);

      expect(setIfAbsent).toHaveBeenCalledWith(expect.stringMatching(/^id-jag-jti:[\w-]{43}$/), expect.any(String), {
        ttlSeconds: 361,
      });
    });

    it.each<[string, () => Promise<WagStore>]>([
      ['is not ready', () => Promise.reject(new Error('not ready'))],
      [
        'fails to write',
        async () => {
          const store = await memory();
          jest.spyOn(store, 'setIfAbsent').mockRejectedValue(new Error('connection lost'));
          return store;
        },
      ],
    ])('refuses with the same neutral text when the store %s, and logs an error', async (_case, store) => {
      const { redeemer, lines, signed } = await setup({ deps: { store } });

      expect(await redeemer.redeem(request(await idJag()), registered)).toEqual(NEUTRAL);
      expect(reasonIn(lines)).toBe('use_not_recorded');
      expect(lines.filter((line) => line.level === 'error')).toHaveLength(1);
      expect(signed).toEqual([]);
    });

    it('refuses an ID-JAG that expired while its client was checked', async () => {
      const { redeemer, lines, clock } = await setup();
      const slow: IdJagClientCheck = {
        readsDocument: true,
        presentsCredentials: true,
        authenticate: async () => {
          clock.seconds = NOW + 331;
          return { authenticated: true };
        },
      };

      expect(await redeemer.redeem(request(await idJag()), slow)).toMatchObject({ error: 'invalid_grant' });
      expect(reasonIn(lines)).toBe('expired');
    });
  });

  describe('while the use is recorded', () => {
    /** A store that takes `seconds` to answer. */
    const slowStore = async (clock: { seconds: number }, seconds: number) => {
      const store = await memory();
      const { setIfAbsent } = store;
      jest.spyOn(store, 'setIfAbsent').mockImplementation(async (...args) => {
        clock.seconds += seconds;
        return setIfAbsent.apply(store, args);
      });
      return async () => store;
    };

    it('starts the lifetime of the token when it is signed', async () => {
      const clock = { seconds: NOW };
      const entry = { accessTokenTtlSeconds: 1 };
      const { redeemer, signed } = await setup({ entry, clock, deps: { store: await slowStore(clock, 5) } });

      expect(await redeemer.redeem(request(await idJag()), registered)).toMatchObject({ expires_in: 1 });
      expect(signed[0]).toMatchObject({ iat: NOW + 5, exp: NOW + 6 });
    });

    it('takes an ID-JAG that expired within the clock tolerance', async () => {
      const clock = { seconds: NOW };
      const { redeemer } = await setup({ clock, deps: { store: await slowStore(clock, 5) } });
      const assertion = await idJag({ iat: NOW - 310, exp: NOW - 10 });

      expect(await redeemer.redeem(request(assertion), registered)).toHaveProperty('access_token');
    });

    it('refuses an ID-JAG that expired meanwhile', async () => {
      const clock = { seconds: NOW };
      const { redeemer, signed, lines } = await setup({ clock, deps: { store: await slowStore(clock, 330) } });

      expect(await redeemer.redeem(request(await idJag()), registered)).toMatchObject({ error: 'invalid_grant' });
      expect(reasonIn(lines)).toBe('expired');
      expect(signed).toEqual([]);
    });
  });

  describe('lifetime', () => {
    it.each([
      ['ten minutes', {}, { exp: NOW + 600 }, undefined],
      ['over ten minutes', {}, { exp: NOW + 601 }, 'lifetime_exceeded'],
      ['as long as its entry allows', { maxAssertionLifetimeSeconds: 900 }, { exp: NOW + 900 }, undefined],
      ['longer than its entry allows', { maxAssertionLifetimeSeconds: 60 }, { exp: NOW + 61 }, 'lifetime_exceeded'],
      ['issued within the clock tolerance', {}, { iat: NOW + 30, exp: NOW + 90 }, undefined],
      ['issued later than that', {}, { iat: NOW + 31, exp: NOW + 90 }, 'issued_in_future'],
    ])('answers one that lives %s', async (_case, entry, claims, reason) => {
      const { redeemer, lines } = await setup({ entry });

      const answer = await redeemer.redeem(request(await idJag(claims)), registered);

      if (reason === undefined) expect(answer).toHaveProperty('access_token');
      else expect(answer).toEqual(NEUTRAL);
      expect(reasonIn(lines)).toBe(reason);
    });
  });

  describe('resource', () => {
    it.each([
      ['this server', AS],
      ['this server with a trailing slash', `${AS}/`],
      ['this server twice', [AS, `${AS}/`]],
    ])('issues a token when the request names %s', async (_case, resource) => {
      const { redeemer } = await setup();
      expect(await redeemer.redeem(request(await idJag(), { resource }), registered)).toHaveProperty('access_token');
    });

    it.each([
      ['another server', 'https://elsewhere.example'],
      ['this server and another', [AS, 'https://elsewhere.example']],
      ['no string', null],
      ['a list with no string', [AS, 7]],
    ])('answers invalid_target when it names %s, before the client is asked for', async (_case, resource) => {
      const { redeemer } = await setup();
      const authenticate = jest.fn(registered.authenticate);

      const answer = await redeemer.redeem(request(await idJag(), { resource }), { ...registered, authenticate });

      expect(answer).toMatchObject({ error: 'invalid_target' });
      expect(authenticate).not.toHaveBeenCalled();
    });
  });

  describe('client', () => {
    const INVALID_CLIENT = { error: 'invalid_client', error_description: 'Client authentication failed' };

    it('refuses a client that does not authenticate, unless the entry accepts public clients', async () => {
      const strict = await setup();
      expect(await strict.redeemer.redeem(request(await idJag()), publicClient)).toEqual(INVALID_CLIENT);

      const open = await setup({ entry: { allowPublicClients: true } });
      expect(await open.redeemer.redeem(request(await idJag()), publicClient)).toHaveProperty('access_token');
    });

    it('accepts a public client only while the entry that verifies the ID-JAG does', async () => {
      const entry: IdJagGrantEntry = { profile: 'id-jag', issuer: IDP, jwks: { keys: [jwk] } };
      const issuers = new IdJagIssuers({ issuers: [entry] }, () => 'entry');
      const { redeemer, signed } = await setup({ deps: { issuers } });
      // The host changed the entry between the two times it is read for one request
      jest
        .spyOn(issuers, 'configuredEntry')
        .mockReturnValueOnce({ entry: { ...entry, allowPublicClients: true }, key: 'before' });

      expect(await redeemer.redeem(request(await idJag()), publicClient)).toEqual(INVALID_CLIENT);
      expect(signed).toEqual([]);
    });

    it('answers a client that does not authenticate alike whether the issuer has an entry or not', async () => {
      const { redeemer, lines } = await setup();
      const byDocument: IdJagClientCheck = { ...publicClient, readsDocument: true };

      for (const iss of [IDP, 'https://other.idp.example']) {
        for (const client of [publicClient, byDocument]) {
          expect(await redeemer.redeem(request(await idJag({ iss })), client)).toEqual(INVALID_CLIENT);
        }
      }
      expect(lines.map(({ args }) => args[1])).toMatchObject([
        { issuer: IDP, hasEntry: true },
        { issuer: IDP, hasEntry: true },
        { issuer: 'https://other.idp.example', hasEntry: false },
        { issuer: 'https://other.idp.example', hasEntry: false },
      ]);
    });

    it('tells only a client that authenticated whether the issuer or the signature was refused', async () => {
      const { redeemer, lines } = await setup();
      const stranger = await generateKeyPair('RS256');
      const cnf = { jkt: 'thumbprint' };
      const forged = await new SignJWT({ iss: IDP, sub: 'U1', aud: AS, jti: 'f', client_id: 'agent', cnf })
        .setProtectedHeader({ alg: 'RS256', kid: 'idp', typ: 'oauth-id-jag+jwt' })
        .setIssuedAt(NOW)
        .setExpirationTime(NOW + 300)
        .sign(stranger.privateKey);
      const ofAnotherIssuer = await idJag({ iss: 'https://other.idp.example', cnf });
      const [header, payload] = forged.split('.');
      const withoutSignature = `${header}.${payload}.!!!`;
      const byDocument: IdJagClientCheck = { ...registered, readsDocument: true };

      const answersTo = async (client: IdJagClientCheck) => [
        await redeemer.redeem(request(forged, { dpopJkt: cnf.jkt }), client),
        await redeemer.redeem(request(ofAnotherIssuer, { dpopJkt: cnf.jkt }), client),
        await redeemer.redeem(request(withoutSignature, { dpopJkt: cnf.jkt }), client),
      ];

      const neutral = { error: 'invalid_grant', error_description: 'The identity assertion was refused' };
      expect(await answersTo(publicClient)).toEqual([neutral, neutral, neutral]);
      expect(await answersTo(byDocument)).toEqual([neutral, neutral, neutral]);
      expect(JSON.stringify(lines)).toContain('invalid_signature');
      expect(await answersTo(registered)).toEqual([
        { error: 'invalid_grant', error_description: 'The identity assertion was refused: invalid_signature' },
        { error: 'invalid_grant', error_description: 'The identity assertion was refused: untrusted_issuer' },
        { error: 'invalid_grant', error_description: 'The identity assertion was refused: malformed' },
      ]);
    });

    it('accepts one that proves the key its ID-JAG is bound to, and binds the token to that key', async () => {
      const { redeemer, signed } = await setup();
      const bound = await idJag({ cnf: { jkt: 'thumbprint' } });

      expect(await redeemer.redeem(request(bound, { dpopJkt: 'thumbprint' }), publicClient)).toMatchObject({
        token_type: 'DPoP',
      });
      expect(signed[0]).toMatchObject({ cnf: { jkt: 'thumbprint' } });
      const unbound = await idJag({ jti: 'j2' });
      expect(await redeemer.redeem(request(unbound, { dpopJkt: 'thumbprint' }), publicClient)).toEqual(INVALID_CLIENT);
    });

    it('refuses an authenticated client that does not prove the key its ID-JAG is bound to', async () => {
      const { redeemer, lines } = await setup();
      const bound = await idJag({ cnf: { jkt: 'thumbprint' } });

      expect(await redeemer.redeem(request(bound, { dpopJkt: 'another' }), registered)).toMatchObject({
        error: 'invalid_grant',
      });
      expect(reasonIn(lines)).toBe('key_not_proven');
    });

    it('refuses an ID-JAG of another client than the one that authenticated', async () => {
      const { redeemer } = await setup();
      expect(await redeemer.redeem(request(await idJag({ client_id: 'other' })), registered)).toEqual({
        error: 'invalid_grant',
        error_description: 'The identity assertion was refused: client_mismatch',
      });
    });

    it("asks for the provider's keys only for an ID-JAG of the client that brings it", async () => {
      const byUrl = { jwks: undefined, jwksUri: 'https://acme.idp.example/keys' };
      const { redeemer } = await setup({ entry: byUrl });
      const keys = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ keys: [jwk] }));

      try {
        const ofAnother = await redeemer.redeem(request(await idJag({ client_id: 'other' })), registered);
        expect(ofAnother).toMatchObject({ error: 'invalid_grant' });
        expect(keys).not.toHaveBeenCalled();

        expect(await redeemer.redeem(request(await idJag()), registered)).toHaveProperty('access_token');
        expect(keys).toHaveBeenCalledTimes(1);
      } finally {
        keys.mockRestore();
      }
    });

    it("answers a client's own error as it is", async () => {
      const { redeemer } = await setup();
      const refused = { error: 'unauthorized_client', error_description: 'not this grant' };

      expect(
        await redeemer.redeem(request(await idJag()), { ...registered, authenticate: async () => refused }),
      ).toEqual(refused);
    });

    it('reads the document of a client known by its URL only for an ID-JAG a trusted provider signed for it', async () => {
      const { redeemer } = await setup();
      const stranger = await generateKeyPair('RS256');
      const forged = await new SignJWT({ iss: IDP, sub: 'U1', aud: AS, jti: 'f', client_id: 'agent' })
        .setProtectedHeader({ alg: 'RS256', kid: 'idp', typ: 'oauth-id-jag+jwt' })
        .setIssuedAt(NOW)
        .setExpirationTime(NOW + 300)
        .sign(stranger.privateKey);
      const authenticate = jest.fn(async () => ({ authenticated: true }));
      const byDocument: IdJagClientCheck = { readsDocument: true, presentsCredentials: true, authenticate };

      const refusedBefore = [
        await redeemer.redeem(request(forged), byDocument),
        await redeemer.redeem(request(await idJag({ iss: 'https://evil.example' })), byDocument),
        await redeemer.redeem(request(await idJag({ client_id: 'other' })), byDocument),
        await redeemer.redeem(request(await idJag()), { ...byDocument, presentsCredentials: false }),
      ];

      expect(refusedBefore.map((answer) => 'error' in answer && answer.error)).toEqual([
        'invalid_grant',
        'invalid_grant',
        'invalid_grant',
        'invalid_client',
      ]);
      expect(authenticate).not.toHaveBeenCalled();
      expect(await redeemer.redeem(request(await idJag()), byDocument)).toHaveProperty('access_token');
      expect(authenticate).toHaveBeenCalledTimes(1);
    });

    it('refuses a client whose document says it has no credentials, whatever it presented', async () => {
      const { redeemer } = await setup();
      const claimsToHaveSome: IdJagClientCheck = { ...publicClient, readsDocument: true, presentsCredentials: true };
      expect(await redeemer.redeem(request(await idJag()), claimsToHaveSome)).toEqual(INVALID_CLIENT);
    });
  });

  describe('person', () => {
    it.each([
      ['a provider that verified it', { email_verified: true }, {}],
      ['a provider that says it did not', { email_verified: false }, { email_verified: false }],
      ['a provider that says nothing', {}, { email_verified: false }],
    ])('marks the email of %s', async (_case, claims, mark) => {
      const { redeemer, signed } = await setup();

      await redeemer.redeem(request(await idJag({ email: 'dana@acme.example', ...claims })), registered);

      expect({ email: signed[0]['email'], email_verified: signed[0]['email_verified'] }).toEqual({
        email: 'dana@acme.example',
        email_verified: undefined,
        ...mark,
      });
    });

    it('marks no email when there is none', async () => {
      const { redeemer, signed } = await setup();
      await redeemer.redeem(request(await idJag()), registered);
      expect(signed[0]).not.toHaveProperty('email_verified');
    });

    it('refuses a reserved subject, naming that to the client', async () => {
      const { redeemer } = await setup();
      for (const sub of ['wag:acme:a1', 'client:agent', 'anon:1']) {
        expect(await redeemer.redeem(request(await idJag({ sub })), registered)).toEqual({
          error: 'invalid_grant',
          error_description: 'The identity assertion names a reserved subject',
        });
      }
    });

    it("refuses a subject that is the client's id, which would make the token the client's own", async () => {
      const refused = { error: 'invalid_grant', error_description: 'The identity assertion names a reserved subject' };
      const plain = await setup();
      expect(await plain.redeemer.redeem(request(await idJag({ sub: 'agent' })), registered)).toEqual(refused);

      const prefixed = await setup({ entry: { subjectPrefix: 'acme:' } });
      const ofPrefixedClient = await idJag({ sub: 'agent', client_id: 'acme:agent' });
      const asPrefixedClient = request(ofPrefixedClient, { clientId: 'acme:agent' });
      expect(await prefixed.redeemer.redeem(asPrefixedClient, registered)).toEqual(refused);
      expect(await prefixed.redeemer.redeem(request(await idJag({ sub: 'agent' })), registered)).toHaveProperty(
        'access_token',
      );
    });
  });

  describe('tenant', () => {
    const tenant = 'tenant';
    const byClaim = (name: string) => (claims: Readonly<Record<string, unknown>>) => claims[name] as string | undefined;

    it.each([
      ['its one tenant', { tenant: 'acme' }, {}, 'acme'],
      ['its one tenant, named again', { tenant: 'acme' }, { aud_tenant: 'acme', tenant: 'acme' }, 'acme'],
      ['the tenant of its aud_tenant', { audTenants: { 'ws-1': 'acme' } }, { aud_tenant: 'ws-1' }, 'acme'],
      ['a tenant the ID-JAG names from its list', { tenants: ['acme', 'globex'] }, { tenant: 'globex' }, 'globex'],
    ])('gives %s', async (_case, entry, claims, expected) => {
      const { redeemer, signed } = await setup({ entry, options: { tenant } });

      expect(await redeemer.redeem(request(await idJag(claims)), registered)).toHaveProperty('access_token');
      expect(signed[0]['tenant']).toBe(expected);
    });

    it.each([
      ['another aud_tenant than its one', { tenant: 'acme' }, { aud_tenant: 'globex' }],
      ['another tenant than its one', { tenant: 'acme' }, { tenant: 'globex' }],
      ['an aud_tenant it does not map', { audTenants: { 'ws-1': 'acme' } }, { aud_tenant: 'ws-2' }],
      ['no aud_tenant where it maps some', { audTenants: { 'ws-1': 'acme' } }, {}],
      [
        'an aud_tenant that is a property of every object',
        { audTenants: { 'ws-1': 'acme' } },
        { aud_tenant: 'toString' },
      ],
      [
        'a tenant beside the one it mapped',
        { audTenants: { 'ws-1': 'acme' } },
        { aud_tenant: 'ws-1', tenant: 'globex' },
      ],
      ['an aud_tenant where it only lists tenants', { tenants: ['acme'] }, { aud_tenant: 'acme', tenant: 'acme' }],
      ['an aud_tenant where it has no tenant', {}, { aud_tenant: 'acme' }],
      ['a tenant where it has none', {}, { tenant: 'acme' }],
    ])('refuses %s', async (_case, entry, claims) => {
      const { redeemer, signed, lines } = await setup({ entry, options: { tenant } });

      expect(await redeemer.redeem(request(await idJag(claims)), registered)).toEqual({
        error: 'invalid_grant',
        error_description: 'The identity assertion was refused: wrong_tenant',
      });
      expect(reasonIn(lines)).toBe('wrong_tenant');
      expect(signed).toEqual([]);
    });

    it('issues a token without a tenant only where the server serves one', async () => {
      for (const entry of [{}, { tenants: ['acme'] }]) {
        const required = await setup({ entry, options: { tenant } });
        expect(await required.redeemer.redeem(request(await idJag()), registered)).toEqual({
          error: 'invalid_grant',
          error_description: 'The identity assertion was refused: wrong_tenant',
        });
        expect(JSON.stringify(required.lines)).toContain('auth.tenantRequired');

        const optional = await setup({ entry, options: { tenant, tenantRequired: false } });
        expect(await optional.redeemer.redeem(request(await idJag()), registered)).toHaveProperty('access_token');
        expect(optional.signed[0]).not.toHaveProperty('tenant');
      }
    });

    it('writes the tenant to the claim a tenant function reads, and refuses one it reads otherwise', async () => {
      const grants = { tenantClaim: 'org' };
      const reads = await setup({
        entry: { tenant: 'acme' },
        grants,
        options: { tenant: (claims) => claims['org'] as string },
      });
      expect(await reads.redeemer.redeem(request(await idJag()), registered)).toHaveProperty('access_token');
      expect(reads.signed[0]).toMatchObject({ org: 'acme' });

      const other = await setup({ entry: { tenant: 'acme' }, grants, options: { tenant: () => 'globex' } });
      expect(await other.redeemer.redeem(request(await idJag()), registered)).toMatchObject({ error: 'invalid_grant' });
    });

    it('writes the listed tenant an ID-JAG names to the claim auth.tenant reads', async () => {
      const entry = { tenants: ['acme', 'globex'] };
      for (const { options, grants, claim } of [
        { options: { tenant: 'org_id' }, grants: {}, claim: 'org_id' },
        { options: { tenant: 'org_id', tenantRequired: false }, grants: {}, claim: 'org_id' },
        { options: { tenant: 'org.id' }, grants: {}, claim: 'org.id' },
        { options: { tenant: byClaim('org') }, grants: { tenantClaim: 'org' }, claim: 'org' },
        { options: { tenant: byClaim('tenant') }, grants: {}, claim: 'tenant' },
      ]) {
        const { redeemer, signed } = await setup({ entry, options, grants });
        expect(await redeemer.redeem(request(await idJag({ tenant: 'globex' })), registered)).toHaveProperty(
          'access_token',
        );
        expect(signed[0][claim]).toBe('globex');
        expect(Object.keys(signed[0]).filter((name) => signed[0][name] === 'globex')).toEqual([claim]);
      }
    });

    it('refuses an ID-JAG whose tenant auth.tenant does not read, rather than leave it out', async () => {
      const { redeemer, signed, lines } = await setup({
        entry: { tenants: ['acme'] },
        options: { tenant: byClaim('org'), tenantRequired: false },
      });

      expect(await redeemer.redeem(request(await idJag({ tenant: 'acme' })), registered)).toMatchObject({
        error: 'invalid_grant',
      });
      expect(reasonIn(lines)).toBe('wrong_tenant');
      expect(JSON.stringify(lines)).toContain('auth.tenant reads another tenant');
      expect(signed).toEqual([]);
    });

    it('refuses a tenant that a tenant function reads and the entry does not list, and logs it', async () => {
      const byMail = (claims: Record<string, unknown>) => String(claims['email']).split('@')[1];
      const { redeemer, signed, lines } = await setup({
        entry: { tenants: ['acme.example'] },
        options: { tenant: byMail, tenantRequired: false },
      });

      const listed = request(await idJag({ email: 'dana@acme.example' }));
      expect(await redeemer.redeem(listed, registered)).toHaveProperty('access_token');
      const unlisted = request(await idJag({ jti: 'j2', email: 'dana@globex.example' }));
      expect(await redeemer.redeem(unlisted, registered)).toMatchObject({ error: 'invalid_grant' });
      expect(reasonIn(lines)).toBe('wrong_tenant');
      expect(JSON.stringify(lines)).toContain('names a tenant that auth.issuerTenants does not list');
      expect(signed).toHaveLength(1);
    });
  });

  describe('resolvePerson', () => {
    type ResolvePerson = NonNullable<AssertionGrantsOptions['resolvePerson']>;
    const NO_ACCESS = { error: 'access_denied', error_description: 'Access to this server was denied' };
    const CLAIMS = { email: 'dana@acme.example', email_verified: true, name: 'Dana' };

    async function resolving(answer: unknown, { grants, ...rest }: Setup = {}) {
      const resolvePerson = jest.fn(
        typeof answer === 'function' ? (answer as ResolvePerson) : () => answer as Awaited<ReturnType<ResolvePerson>>,
      );
      return { resolvePerson, ...(await setup({ ...rest, grants: { ...grants, resolvePerson } })) };
    }

    it('is given the verified facts, and not the ID-JAG', async () => {
      const entry = { id: 'acme-idp', organization: 'acme', tenant: 'acme', subjectPrefix: 'acme:' };
      const { redeemer, resolvePerson } = await resolving(undefined, { entry, options: { tenant: 'tenant' } });

      await redeemer.redeem(request(await idJag(CLAIMS), { requestedScopes: ['read'] }), registered);

      expect(resolvePerson.mock.calls).toEqual([
        [
          {
            issuer: IDP,
            entryId: 'acme-idp',
            organization: 'acme',
            subject: 'U1',
            email: 'dana@acme.example',
            emailVerified: true,
            name: 'Dana',
            tenant: 'acme',
            clientId: 'agent',
            scopes: ['read'],
          },
        ],
      ]);
    });

    it.each([
      ['says false', { email_verified: false }],
      ['says nothing', {}],
      ['says no as text', { email_verified: 'false' }],
    ])('is told an email is not verified when the provider %s', async (_case, claims) => {
      const { redeemer, resolvePerson } = await resolving(undefined);
      await redeemer.redeem(request(await idJag({ email: 'dana@acme.example', ...claims })), registered);
      expect(resolvePerson).toHaveBeenCalledWith(expect.objectContaining({ emailVerified: false }));
    });

    it("names the host's user as their own sign-in does, without what the provider says of them", async () => {
      const { redeemer, signed } = await resolving({ sub: 'user-7' }, { entry: { subjectPrefix: 'acme:' } });

      const answer = await redeemer.redeem(request(await idJag(CLAIMS)), registered);

      expect(answer).toMatchObject({ access_token: 'signed-token', scope: 'read write' });
      expect(signed[0]).toEqual({
        sub: 'user-7',
        sub_id: { format: 'opaque', id: 'user-7' },
        client_id: 'agent',
        gty: JWT_BEARER,
        id_jag: { iss: IDP, entry: expect.any(String) },
        scope: 'read write',
        frontmcp_server: 'chat',
        iss: AS,
        aud: AS,
        iat: NOW,
        exp: NOW + 3600,
        jti: expect.any(String),
      });
    });

    it('names a user of the remote provider, and of one of several, by the issuer of that provider', async () => {
      const REMOTE = 'https://login.example.com';
      const remote = await resolving({ sub: 'user-7' }, { options: { ownIssuer: () => REMOTE } });
      await remote.redeemer.redeem(request(await idJag()), registered);
      expect(remote.signed[0]['sub_id']).toEqual({ format: 'iss_sub', iss: REMOTE, sub: 'user-7' });

      // As that provider names them at sign-in, whatever spelling the host answers
      const options = { signInIssuer: (issuer: string) => (issuer === `${REMOTE}/` ? REMOTE : undefined) };
      const several = await resolving({ sub: 'user-7', issuer: `${REMOTE}/` }, { options });
      await several.redeemer.redeem(request(await idJag()), registered);
      expect(several.signed[0]['sub_id']).toEqual({ format: 'iss_sub', iss: REMOTE, sub: 'user-7' });
    });

    it('keeps an unverified email marked when the host names it too', async () => {
      const { redeemer, signed } = await resolving({ sub: 'user-7', email: 'Dana@acme.example', name: 'D.' });
      await redeemer.redeem(request(await idJag({ email: 'dana@acme.example' })), registered);
      expect(signed[0]).toMatchObject({ email: 'Dana@acme.example', email_verified: false, name: 'D.' });

      const own = await resolving({ sub: 'user-7', email: 'dana@host.example' });
      await own.redeemer.redeem(request(await idJag({ email: 'dana@acme.example' })), registered);
      expect(own.signed[0]).toMatchObject({ email: 'dana@host.example' });
      expect(own.signed[0]).not.toHaveProperty('email_verified');
    });

    it('leaves the person a user of their provider when it answers nothing', async () => {
      const { redeemer, signed } = await resolving(undefined, { entry: { subjectPrefix: 'acme:' } });
      await redeemer.redeem(request(await idJag()), registered);
      expect(signed[0]).toMatchObject({
        sub: 'acme:U1',
        sub_id: { format: 'iss_sub', iss: IDP, sub: 'acme:U1' },
      });
    });

    it('says whether the token keeps how the provider signed its user in; who acts for them stays', async () => {
      const SIGN_IN = { acr: 'urn:acme:gold', amr: ['mfa'], auth_time: NOW - 60 };
      const act = { sub: 'agent-1', iss: IDP };
      const tokenFor = async (answer: unknown) => {
        const { redeemer, signed } = await resolving(answer);
        await redeemer.redeem(request(await idJag({ ...SIGN_IN, act })), registered);
        return signed[0];
      };

      expect(await tokenFor({ sub: 'user-7', keepSignIn: true })).toMatchObject({ sub: 'user-7', ...SIGN_IN, act });
      for (const answer of [{ sub: 'user-7' }, { sub: 'user-7', keepSignIn: false }]) {
        const token = await tokenFor(answer);
        expect(token).toMatchObject({ sub: 'user-7', act });
        for (const claim of Object.keys(SIGN_IN)) expect(token).not.toHaveProperty(claim);
      }
    });

    it("is given the provider's name for your user, and the SAML subject of an entry with samlIssuer", async () => {
      const samlIssuer = 'https://saml.acme.example/entity';
      const subId = { format: 'saml-nameid', issuer: samlIssuer, nameid: 'dana', sp_name_qualifier: AS };
      const { redeemer, resolvePerson, signed } = await resolving({ sub: 'user-7' }, { entry: { samlIssuer } });

      await redeemer.redeem(request(await idJag({ sub_id: subId, aud_sub: 'user-9' })), registered);

      expect(resolvePerson.mock.calls[0][0]).toMatchObject({
        audSub: 'user-9',
        samlSubject: { issuer: samlIssuer, nameId: 'dana', spNameQualifier: AS },
      });
      expect(signed[0]).toMatchObject({ sub: 'user-7', sub_id: { format: 'opaque', id: 'user-7' } });
    });

    it('is not asked for a person an entry with samlIssuer cannot name', async () => {
      const entry = { samlIssuer: 'https://saml.acme.example/entity' };
      const { redeemer, resolvePerson, lines } = await resolving({ sub: 'user-7' }, { entry });

      expect(await redeemer.redeem(request(await idJag()), registered)).toEqual(NEUTRAL);

      expect(reasonIn(lines)).toBe('invalid_claim');
      expect(resolvePerson).not.toHaveBeenCalled();
    });

    it('says who a person is where two aud_tenant values stand for one tenant', async () => {
      const entry = { audTenants: { 'ws-1': 'acme', 'ws-2': 'acme' } };
      const options = { tenant: 'tenant' };
      const byWorkspace = await resolving(
        ({ audTenant }: { audTenant?: string }) => ({ sub: `user-of-${audTenant}` }),
        {
          entry,
          options,
        },
      );
      for (const audTenant of ['ws-1', 'ws-2']) {
        const assertion = await idJag({ aud_tenant: audTenant, jti: audTenant });
        await byWorkspace.redeemer.redeem(request(assertion), registered);
      }
      expect(byWorkspace.signed.map(({ sub, tenant }) => [sub, tenant])).toEqual([
        ['user-of-ws-1', 'acme'],
        ['user-of-ws-2', 'acme'],
      ]);

      const silent = await resolving(undefined, { entry, options });
      expect(await silent.redeemer.redeem(request(await idJag({ aud_tenant: 'ws-1' })), registered)).toEqual(NEUTRAL);
      expect(reasonIn(silent.lines)).toBe('person_not_resolved');
      expect(JSON.stringify(silent.lines)).toContain('several aud_tenant values');
      expect(silent.signed).toEqual([]);
    });

    it('denies a person without an account, saying no more, and uses up nothing', async () => {
      const answers: unknown[] = [false, { sub: 'user-7' }];
      const { redeemer, signed, lines } = await resolving(() => answers.shift());
      const assertion = await idJag(CLAIMS);

      expect(await redeemer.redeem(request(assertion), registered)).toEqual(NO_ACCESS);
      expect(signed).toEqual([]);
      expect(JSON.stringify(lines)).not.toMatch(/U1|dana/i);
      expect(await redeemer.redeem(request(assertion), registered)).toHaveProperty('access_token');
    });

    it.each<[string, unknown]>([
      ['null', null],
      ['true', true],
      ['text', 'user-7'],
      ['a list', ['user-7']],
      ['no sub', { userId: 'user-7' }],
      ['an empty sub', { sub: '' }],
      ['a sub that is no text', { sub: 7 }],
      ['an issuer nobody signs in through', { sub: 'user-7', issuer: IDP }],
      ['a tenant that is no text', { sub: 'user-7', tenant: 7 }],
      ['scopes that are no list', { sub: 'user-7', scopes: 'read' }],
      ['an email that is no text', { sub: 'user-7', email: 7 }],
      ['a name that is no text', { sub: 'user-7', name: {} }],
      ['a keepSignIn that is no boolean', { sub: 'user-7', keepSignIn: 'yes' }],
    ])('refuses when it answers %s, and logs an error', async (_case, answer) => {
      const { redeemer, signed, lines } = await resolving(answer);
      expect(await redeemer.redeem(request(await idJag()), registered)).toEqual(NEUTRAL);
      expect(reasonIn(lines)).toBe('person_not_resolved');
      expect(lines.filter((line) => line.level === 'error')).toHaveLength(1);
      expect(signed).toEqual([]);
    });

    it('refuses when it fails, and logs the kind of error without its text', async () => {
      const { redeemer, lines } = await resolving(async () => {
        throw new TypeError('no row for dana@acme.example');
      });
      expect(await redeemer.redeem(request(await idJag(CLAIMS)), registered)).toEqual(NEUTRAL);
      expect(reasonIn(lines)).toBe('person_not_resolved');
      expect(JSON.stringify(lines)).toContain('TypeError');
      expect(JSON.stringify(lines)).not.toContain('dana');
    });

    it('refuses when it does not answer within five seconds', async () => {
      const assertion = await idJag();
      const { redeemer, lines } = await resolving(() => new Promise(() => undefined));
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      try {
        const answer = redeemer.redeem(request(assertion), registered);
        while (jest.getTimerCount() === 0) await new Promise((resolve) => setImmediate(resolve));
        jest.advanceTimersByTime(5000);
        expect(await answer).toEqual(NEUTRAL);
      } finally {
        jest.useRealTimers();
      }
      expect(reasonIn(lines)).toBe('person_not_resolved');
    });

    it.each([
      ['a reserved subject', { sub: 'wag:acme:a1' }],
      ['an anonymous subject', { sub: 'anon:1' }],
      ['the client itself', { sub: 'agent' }],
    ])('refuses %s', async (_case, answer) => {
      const { redeemer, signed } = await resolving(answer);
      expect(await redeemer.redeem(request(await idJag()), registered)).toMatchObject({ error: 'invalid_grant' });
      expect(signed).toEqual([]);
    });

    it('takes scopes away, and never adds one', async () => {
      const { redeemer, signed } = await resolving({ sub: 'user-7', scopes: ['read', 'admin'] });
      expect(await redeemer.redeem(request(await idJag({ scope: 'read write' })), registered)).toMatchObject({
        scope: 'read',
      });
      expect(signed[0]['scope']).toBe('read');

      const none = await resolving({ sub: 'user-7', scopes: [] });
      const asked = request(await idJag(), { requestedScopes: ['read'] });
      expect(await none.redeemer.redeem(asked, registered)).toMatchObject({ error: 'invalid_scope' });
      expect(await none.redeemer.redeem(request(await idJag()), registered)).not.toHaveProperty('scope');
    });

    it.each<[string, Partial<IdJagGrantEntry>, Record<string, unknown>, string | undefined, string | undefined]>([
      ["the host's tenant for an entry without one", {}, {}, 'acme', 'acme'],
      ['one the entry lists', { tenants: ['acme', 'globex'] }, {}, 'globex', 'globex'],
      ["the entry's tenant, confirmed", { tenant: 'acme' }, {}, 'acme', 'acme'],
      ["the entry's tenant, when the host names none", { tenant: 'acme' }, {}, undefined, 'acme'],
      ["the ID-JAG's tenant, when the host names none", { tenants: ['acme'] }, { tenant: 'acme' }, undefined, 'acme'],
    ])('gives %s', async (_case, entry, claims, tenant, expected) => {
      const { redeemer, signed } = await resolving({ sub: 'user-7', tenant }, { entry, options: { tenant: 'tenant' } });
      expect(await redeemer.redeem(request(await idJag(claims)), registered)).toHaveProperty('access_token');
      expect(signed[0]['tenant']).toBe(expected);
    });

    it('issues a token without a tenant only where the server serves one', async () => {
      const required = await resolving({ sub: 'user-7' }, { options: { tenant: 'tenant' } });
      expect(await required.redeemer.redeem(request(await idJag()), registered)).toMatchObject({
        error: 'invalid_grant',
      });
      expect(reasonIn(required.lines)).toBe('wrong_tenant');

      const optional = await resolving({ sub: 'user-7' }, { options: { tenant: 'tenant', tenantRequired: false } });
      expect(await optional.redeemer.redeem(request(await idJag()), registered)).toHaveProperty('access_token');
      expect(optional.signed[0]).not.toHaveProperty('tenant');
    });

    it.each<[string, Partial<IdJagGrantEntry>, Record<string, unknown>]>([
      ["than the entry's one", { tenant: 'acme' }, {}],
      ['than those the entry lists', { tenants: ['acme'] }, {}],
      ['than those the entry maps', { audTenants: { 'ws-1': 'acme', 'ws-2': 'beta' } }, { aud_tenant: 'ws-1' }],
      ['than the ID-JAG names', { tenants: ['acme', 'globex'] }, { tenant: 'acme' }],
    ])('refuses another tenant %s', async (_case, entry, claims) => {
      const answer = { sub: 'user-7', tenant: 'globex' };
      const { redeemer, signed, lines } = await resolving(answer, { entry, options: { tenant: 'tenant' } });
      expect(await redeemer.redeem(request(await idJag(claims)), registered)).toEqual(NEUTRAL);
      expect(reasonIn(lines)).toBe('person_not_resolved');
      expect(signed).toEqual([]);
    });

    describe('with an auth.tenant that reads the domain of the email', () => {
      const tenant = (claims: Readonly<Record<string, unknown>>) => String(claims['email']).split('@')[1];
      const user = { sub: 'user-7', email: 'dana@acme.example' };

      it('accepts a user in a tenant the entry lists', async () => {
        const entry = { tenants: ['acme.example'] };
        const { redeemer, signed } = await resolving(user, { entry, options: { tenant } });
        expect(await redeemer.redeem(request(await idJag()), registered)).toHaveProperty('access_token');
        expect(signed[0]).toMatchObject({ sub: 'user-7', email: 'dana@acme.example' });
      });

      it.each<[string, Setup, string]>([
        ['another than the entry lists', { entry: { tenants: ['globex.example'] } }, "none of the entry's tenants"],
        ['one for an entry that lists none', {}, 'a tenant that resolvePerson answers itself'],
        [
          "one for an entry of remote mode's provider that lists none",
          { options: { ownIssuer: () => IDP } },
          'a tenant that resolvePerson answers itself',
        ],
      ])('refuses %s, and says what to answer', async (_case, { entry, options }, why) => {
        const { redeemer, signed, lines } = await resolving(user, { entry, options: { ...options, tenant } });
        expect(await redeemer.redeem(request(await idJag()), registered)).toEqual({
          error: 'invalid_grant',
          error_description: 'The identity assertion was refused: wrong_tenant',
        });
        expect(JSON.stringify(lines)).toContain(why);
        expect(signed).toEqual([]);
      });

      it('accepts the tenant the host answers itself', async () => {
        const { redeemer } = await resolving({ ...user, tenant: 'acme.example' }, { options: { tenant } });
        expect(await redeemer.redeem(request(await idJag()), registered)).toHaveProperty('access_token');
      });
    });

    it('refuses a user of a sign-in provider that auth.issuerTenants does not let into the tenant', async () => {
      const LOGIN = 'https://login.example.com';
      const options: Partial<IdJagRedeemerOptions> = {
        tenant: 'tenant',
        tenantRequired: false,
        signInIssuer: (issuer) => (issuer === LOGIN ? issuer : undefined),
        mayNameTenant: (issuer, tenant, { issuer: provider }) =>
          issuer === LOGIN && tenant === 'acme' && provider === IDP,
      };
      const inTenant = (tenant?: string) => ({ sub: 'user-7', issuer: LOGIN, ...(tenant && { tenant }) });

      for (const tenant of ['acme', undefined]) {
        const { redeemer } = await resolving(inTenant(tenant), { options });
        expect(await redeemer.redeem(request(await idJag()), registered)).toHaveProperty('access_token');
      }
      const other = await resolving(inTenant('globex'), { options });
      expect(await other.redeemer.redeem(request(await idJag()), registered)).toMatchObject({ error: 'invalid_grant' });
      expect(JSON.stringify(other.lines)).toContain('auth.issuerTenants does not list globex');

      // Remote mode's provider names the server's own users, in any tenant
      const own = await resolving(inTenant('globex'), { options: { ...options, ownIssuer: () => LOGIN } });
      expect(await own.redeemer.redeem(request(await idJag()), registered)).toHaveProperty('access_token');
    });

    it('refuses a tenant whose claim authorities.claimsMapping reads roles from', async () => {
      const answer = { sub: 'user-7', tenant: 'acme' };
      const options = { tenant: 'org_id', claimsMapping: { roles: 'org_id' } };
      const { redeemer, signed, lines } = await resolving(answer, { options });
      expect(await redeemer.redeem(request(await idJag()), registered)).toMatchObject({ error: 'invalid_grant' });
      expect(JSON.stringify(lines)).toContain(
        "no tenant can be in 'org_id', the claim authorities.claimsMapping.roles",
      );
      expect(signed).toEqual([]);

      const other = await resolving(answer, { options: { ...options, claimsMapping: { roles: 'groups' } } });
      expect(await other.redeemer.redeem(request(await idJag()), registered)).toHaveProperty('access_token');
      expect(other.signed[0]['org_id']).toBe('acme');
    });

    it('refuses a tenant when auth.tenant would not read it from the token', async () => {
      const answer = { sub: 'user-7', tenant: 'acme' };
      for (const tenant of [undefined, 'client_id', () => 'globex']) {
        const { redeemer, signed } = await resolving(answer, { options: { tenant } });
        expect(await redeemer.redeem(request(await idJag()), registered)).toMatchObject({ error: 'invalid_grant' });
        expect(signed).toEqual([]);
      }
    });

    it('is asked only for an ID-JAG that passed every other check of it', async () => {
      const { redeemer, resolvePerson } = await resolving({ sub: 'user-7' }, { entry: { tenant: 'acme' } });
      const refused = [
        request(await idJag({ exp: NOW + 601 })),
        request(await idJag({ aud_tenant: 'globex' })),
        request(await idJag({ client_id: 'other' })),
        request(await idJag(), { resource: 'https://elsewhere.example' }),
      ];
      for (const each of refused) expect(await redeemer.redeem(each, registered)).toHaveProperty('error');
      expect(await redeemer.redeem(request(await idJag()), publicClient)).toHaveProperty('error');
      expect(resolvePerson).not.toHaveBeenCalled();
    });
  });

  describe('resolveIssuer', () => {
    const answered = (issuer: string): IdJagResolvedEntry => ({
      profile: 'id-jag',
      issuer,
      jwks: { keys: [jwk] },
      subjectPrefix: 'acme:',
    });

    it('redeems an ID-JAG of an issuer the host knows, under the entry it answered', async () => {
      const resolveIssuer = jest.fn(async (issuer: string) => answered(issuer));
      const { redeemer, signed } = await setup({ grants: { issuers: [], resolveIssuer } });

      expect(await redeemer.redeem(request(await idJag()), registered)).toHaveProperty('access_token');
      expect(signed[0]).toMatchObject({ sub: 'acme:U1', sub_id: { format: 'iss_sub', iss: IDP, sub: 'acme:U1' } });
      expect(resolveIssuer).toHaveBeenCalledWith(IDP);
    });

    it('answers an issuer the host does not know, and one it could not look up', async () => {
      const unknown = await setup({ grants: { issuers: [], resolveIssuer: () => undefined } });
      expect(await unknown.redeemer.redeem(request(await idJag()), registered)).toEqual({
        error: 'invalid_grant',
        error_description: 'The identity assertion was refused: untrusted_issuer',
      });

      const resolveIssuer = () => Promise.reject(new Error('database down'));
      const failing = await setup({ grants: { issuers: [], resolveIssuer } });
      expect(await failing.redeemer.redeem(request(await idJag()), registered)).toEqual(NEUTRAL);
      expect(reasonIn(failing.lines)).toBe('issuer_not_resolved');
      expect(failing.lines.some((line) => line.level === 'error')).toBe(true);
    });

    it('gives a client that proves nothing one answer, whether the host knows the issuer or not', async () => {
      for (const answer of [answered, () => undefined]) {
        const { redeemer } = await setup({ grants: { issuers: [], resolveIssuer: answer } });
        for (const claims of [{}, { aud: 'https://elsewhere.example' }]) {
          expect(await redeemer.redeem(request(await idJag(claims)), publicClient)).toEqual({
            error: 'invalid_client',
            error_description: 'Client authentication failed',
          });
        }
      }
    });

    it('is not asked for an ID-JAG that is for another server or client, or has expired', async () => {
      const resolveIssuer = jest.fn(answered);
      const { redeemer } = await setup({ grants: { issuers: [], resolveIssuer } });
      for (const claims of [
        { aud: 'https://elsewhere.example' },
        { client_id: 'other' },
        { iat: NOW - 400, exp: NOW - 100 },
      ]) {
        expect(await redeemer.redeem(request(await idJag(claims)), registered)).toMatchObject({
          error: 'invalid_grant',
        });
      }
      expect(resolveIssuer).not.toHaveBeenCalled();
    });
  });

  it('gives the scopes of the ID-JAG within the allowed ones, and only those asked for', async () => {
    const { redeemer } = await setup();
    const narrowed = request(await idJag(), { requestedScopes: ['write', 'admin'] });
    expect(await redeemer.redeem(narrowed, registered)).toMatchObject({ scope: 'write' });
  });

  it('answers a request for scopes of which none can be given, and leaves its ID-JAG unused', async () => {
    const { redeemer, signed, lines } = await setup();
    const assertion = await idJag({ scope: 'read admin' });

    for (const requestedScopes of [['write'], ['admin']]) {
      expect(await redeemer.redeem(request(assertion, { requestedScopes }), registered)).toEqual({
        error: 'invalid_scope',
        error_description: 'None of the requested scopes can be granted',
      });
    }
    expect(signed).toEqual([]);
    expect(JSON.stringify(lines)).toContain('none of the requested scopes');

    const grantable = request(assertion, { requestedScopes: ['read', 'write'] });
    expect(await redeemer.redeem(grantable, registered)).toMatchObject({ scope: 'read' });
  });

  it('issues a token without scopes for an ID-JAG that names none, whatever the client asks for', async () => {
    for (const scope of [undefined, '']) {
      const { redeemer, signed } = await setup();
      const answer = await redeemer.redeem(
        request(await idJag({ scope }), { requestedScopes: ['read', 'write'] }),
        registered,
      );
      expect(answer).toHaveProperty('access_token');
      expect(answer).not.toHaveProperty('scope');
      expect(signed[0]).toMatchObject({ scope: '' });
    }
  });

  it('gives the token the lifetime of its entry, and its apps when incremental authorization is on', async () => {
    const entry = { apps: ['crm'], accessTokenTtlSeconds: 300 };
    const { redeemer, signed } = await setup({ entry, options: { incrementalAuth: true } });

    expect(await redeemer.redeem(request(await idJag()), registered)).toMatchObject({ expires_in: 300 });
    expect(signed[0]).toMatchObject({ authorized_apps: ['crm'], exp: NOW + 300 });

    const none = await setup({ options: { incrementalAuth: true } });
    await none.redeemer.redeem(request(await idJag()), registered);
    expect(none.signed[0]).toMatchObject({ authorized_apps: [] });
  });

  it('logs a refusal without the assertion, its subject or its email', async () => {
    const { redeemer, lines } = await setup({ entry: { tenant: 'acme' }, options: { tenant: 'tenant' } });
    const assertion = await idJag({ sub: 'U-secret', email: 'dana@acme.example', aud_tenant: 'globex' });

    await redeemer.redeem(request(assertion), registered);

    const logged = JSON.stringify(lines);
    expect(logged).toContain('wrong_tenant');
    for (const secret of [assertion, 'U-secret', 'dana@acme.example']) expect(logged).not.toContain(secret);
  });

  it('throws an error that is no refusal', async () => {
    const { redeemer } = await setup({ deps: { sign: () => Promise.reject(new Error('no signing key')) } });
    await expect(redeemer.redeem(request(await idJag()), registered)).rejects.toThrow('no signing key');
  });
});
