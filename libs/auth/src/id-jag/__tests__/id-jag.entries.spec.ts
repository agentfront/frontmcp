import type {
  AssertionGrantsOptions,
  IdJagGrantEntry,
  IdJagResolvedEntry,
} from '../../assertion-grants/assertion-grants.types';
import type { AuthLogger } from '../../common/auth-logger.interface';
import { IdJagIssuerLookupError, IdJagIssuers, type IdJagIssuersDeps } from '../id-jag.entries';
import { idJagAccessTokenClaims, idJagEntryKeys, providersPerson } from '../id-jag.token';

const IDP = 'https://acme.idp.example';
const KEY_A = { kty: 'EC', crv: 'P-256', x: 'a', y: 'a', kid: 'a' };
const KEY_B = { kty: 'EC', crv: 'P-256', x: 'b', y: 'b', kid: 'b' };

const entry = (fields: Partial<IdJagGrantEntry> = {}): IdJagGrantEntry => ({
  profile: 'id-jag',
  issuer: IDP,
  jwks: { keys: [KEY_A, KEY_B] },
  tenants: ['acme', 'globex'],
  ...fields,
});

const entryKey = idJagEntryKeys(new TextEncoder().encode('s'.repeat(32)));

/** The claims of a token issued under `issuedUnder`. */
const tokenOf = (issuedUnder: IdJagGrantEntry) =>
  idJagAccessTokenClaims({
    entry: issuedUnder,
    entryKey: entryKey(issuedUnder),
    person: providersPerson(issuedUnder, 'U1', {}),
    clientId: 'agent',
    scopes: [],
  });

const issuersOf = (...issuers: IdJagGrantEntry[]) => new IdJagIssuers({ issuers }, entryKey);

describe('the tokens issued under an entry', () => {
  it.each<[string, Partial<IdJagGrantEntry>]>([
    ['another id', { id: 'acme-idp' }],
    ['another token lifetime', { accessTokenTtlSeconds: 60 }],
    ['another limit of the ID-JAG lifetime', { maxAssertionLifetimeSeconds: 60 }],
    ['its keys and tenants in another order', { jwks: { keys: [KEY_B, KEY_A] }, tenants: ['globex', 'acme'] }],
    ['a default written out', { subjects: 'provider', subjectPrefix: '' }],
  ])('keeps a token of an entry that only got %s', async (_case, fields) => {
    expect(await issuersOf(entry(fields)).check(tokenOf(entry()))).toMatchObject({ state: 'live' });
  });

  it.each<[string, Partial<IdJagGrantEntry>]>([
    ['other keys', { jwks: { keys: [KEY_A] } }],
    ['another prefix', { subjectPrefix: 'acme:' }],
    ['other tenants', { tenants: ['acme'] }],
    ['other people', { subjects: 'server' }],
    ['another organization', { organization: 'acme' }],
    ['other apps', { apps: ['crm'] }],
    ['public clients', { allowPublicClients: true }],
    ['a SAML issuer', { samlIssuer: 'https://saml.acme.example' }],
  ])('ends a token of an entry that got %s, and still knows its issuer', async (_case, fields) => {
    const entries = issuersOf(entry(fields));
    expect(await entries.check(tokenOf(entry()))).toMatchObject({ state: 'ended' });
    expect(await entries.entryOf(IDP)).toBeDefined();
  });

  it('ends a token whose issuer has no id-jag entry any more, and one that names no entry', async () => {
    const others = [entry({ issuer: 'https://other.idp.example' }), { ...entry(), profile: 'wag' }];
    const entries = new IdJagIssuers({ issuers: others }, entryKey);
    expect(await entries.check(tokenOf(entry()))).toMatchObject({ state: 'ended' });
    expect(await entries.entryOf(IDP)).toBeUndefined();

    const unnamed = { ...tokenOf(entry()), id_jag: undefined };
    expect(await issuersOf(entry()).check(unnamed)).toMatchObject({ state: 'ended' });
  });

  it('go by the entry they name, whatever grant they say they are from', async () => {
    const entries = issuersOf(entry());
    expect(await entries.check({ ...tokenOf(entry()), gty: undefined })).toMatchObject({ state: 'live' });
    expect(await entries.check({ ...tokenOf(entry({ apps: ['crm'] })), gty: undefined })).toMatchObject({
      state: 'ended',
    });
  });
});

describe('resolveIssuer', () => {
  const CUSTOMER = 'https://customer.idp.example';
  const customer = (fields: Partial<IdJagResolvedEntry> = {}): IdJagResolvedEntry =>
    ({
      profile: 'id-jag',
      issuer: CUSTOMER,
      jwks: { keys: [KEY_A] },
      subjectPrefix: 'customer:',
      ...fields,
    }) as IdJagResolvedEntry;

  interface Setup {
    configured?: IdJagGrantEntry[];
    answer?: AssertionGrantsOptions['resolveIssuer'];
    deps?: IdJagIssuersDeps;
  }

  function setup({ configured = [], answer, deps }: Setup = {}) {
    const clock = { ms: 1_800_000_000_000 };
    const resolveIssuer = jest.fn(answer ?? (async (issuer: string) => customer({ issuer })));
    const logger = { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() } satisfies AuthLogger;
    const issuers = new IdJagIssuers({ issuers: configured, resolveIssuer }, entryKey, {
      now: () => clock.ms,
      logger,
      ...deps,
    });
    return { issuers, resolveIssuer, clock, logger };
  }

  it('is not asked about a configured issuer, whose entry wins', async () => {
    const { issuers, resolveIssuer } = setup({ configured: [entry()] });
    expect((await issuers.find(IDP))?.entry).toEqual(entry());
    expect(await issuers.check(tokenOf(entry()))).toMatchObject({ state: 'live' });
    expect(resolveIssuer).not.toHaveBeenCalled();
  });

  it('is asked once for all requests that wait, and again after a minute', async () => {
    const { issuers, resolveIssuer, clock } = setup();
    const found = await Promise.all(Array.from({ length: 5 }, () => issuers.find(CUSTOMER)));
    expect(found.map((each) => each?.entry)).toEqual(Array.from({ length: 5 }, () => customer()));

    clock.ms += 59_999;
    await issuers.find(CUSTOMER);
    expect(resolveIssuer.mock.calls).toEqual([[CUSTOMER]]);
    clock.ms += 1;
    await issuers.find(CUSTOMER);
    expect(resolveIssuer).toHaveBeenCalledTimes(2);
  });

  it('is asked about an issuer it does not know again after ten seconds', async () => {
    const { issuers, resolveIssuer, clock } = setup({ answer: () => null });
    expect(await issuers.find(CUSTOMER)).toBeUndefined();
    clock.ms += 9_999;
    expect(await issuers.find(CUSTOMER)).toBeUndefined();
    expect(resolveIssuer).toHaveBeenCalledTimes(1);
    clock.ms += 1;
    await issuers.find(CUSTOMER);
    expect(resolveIssuer).toHaveBeenCalledTimes(2);
  });

  it('ends the tokens of an entry within a minute after it was removed or changed', async () => {
    let stored: IdJagResolvedEntry | undefined = customer();
    const { issuers, clock } = setup({ answer: () => stored });
    const token = tokenOf(customer());
    expect(await issuers.check(token)).toMatchObject({ state: 'live' });

    stored = customer({ apps: ['crm'] });
    clock.ms += 60_000;
    expect(await issuers.check(token)).toMatchObject({ state: 'ended' });
    expect(await issuers.entryOf(CUSTOMER)).toBeDefined();

    stored = undefined;
    clock.ms += 60_000;
    expect(await issuers.check(tokenOf(customer({ apps: ['crm'] })))).toMatchObject({ state: 'ended' });
    expect(await issuers.entryOf(CUSTOMER)).toBeUndefined();
    expect(issuers.keptEntry(CUSTOMER)).toBeUndefined();
  });

  it.each([
    ['text that is no URL', 'customer'],
    ['http', 'http://customer.idp.example'],
    ['a loopback address', 'http://127.0.0.1:4000'],
    ['a query', `${CUSTOMER}?id=1`],
    ['credentials', 'https://user:password@customer.idp.example'],
    ['another spelling', 'https://CUSTOMER.idp.example'],
    ['more than 512 characters', `${CUSTOMER}/${'a'.repeat(512 - CUSTOMER.length)}`],
  ])('is not asked about an issuer with %s', async (_case, issuer) => {
    const { issuers, resolveIssuer } = setup();
    expect(await issuers.find(issuer)).toBeUndefined();
    expect(resolveIssuer).not.toHaveBeenCalled();
  });

  it('refuses while the host cannot say, and asks again at the next request', async () => {
    let fails = true;
    const { issuers, resolveIssuer } = setup({
      answer: async () => {
        if (fails) throw new Error('database down');
        return customer();
      },
    });
    await expect(issuers.find(CUSTOMER)).rejects.toBeInstanceOf(IdJagIssuerLookupError);
    fails = false;
    expect(await issuers.find(CUSTOMER)).toBeDefined();
    expect(resolveIssuer).toHaveBeenCalledTimes(2);
  });

  it('gives up on a host that does not answer within five seconds', async () => {
    jest.useFakeTimers();
    try {
      const { issuers } = setup({ answer: () => new Promise<undefined>(() => undefined) });
      const found = expect(issuers.find(CUSTOMER)).rejects.toBeInstanceOf(IdJagIssuerLookupError);
      await jest.advanceTimersByTimeAsync(5000);
      await found;
    } finally {
      jest.useRealTimers();
    }
  });

  it('asks for at most 20 issuers at once that no token of this server names', async () => {
    const waiting: Array<() => void> = [];
    const answer = (issuer: string) =>
      new Promise<IdJagResolvedEntry>((resolve) =>
        waiting.push(() => resolve(customer({ issuer, ...(issuer !== CUSTOMER && { subjectPrefix: `${issuer}:` }) }))),
      );
    const { issuers, resolveIssuer } = setup({ answer });
    const strangers = Promise.allSettled(
      Array.from({ length: 20 }, (_, index) => issuers.find(`https://idp-${index}.example`)),
    );

    await expect(issuers.find(CUSTOMER)).rejects.toThrow('too many unknown issuers');
    const ownToken = issuers.check(tokenOf(customer()));
    await Promise.resolve();
    expect(resolveIssuer).toHaveBeenLastCalledWith(CUSTOMER);

    waiting.forEach((answered) => answered());
    expect(await ownToken).toMatchObject({ state: 'live' });
    expect((await strangers).every(({ status }) => status === 'fulfilled')).toBe(true);
  });

  it('asks about a customer it knew before however many strangers wait', async () => {
    const waiting: Array<() => void> = [];
    const answer = (issuer: string) =>
      issuer === CUSTOMER ? customer() : new Promise<undefined>((resolve) => waiting.push(() => resolve(undefined)));
    const { issuers, clock } = setup({ answer });
    expect(await issuers.find(CUSTOMER)).toBeDefined();
    clock.ms += 60_000;
    const strangers = Array.from({ length: 20 }, (_, index) => issuers.find(`https://idp-${index}.example`));

    expect(await issuers.find(CUSTOMER)).toBeDefined();
    waiting.forEach((answered) => answered());
    expect(await Promise.all(strangers)).toEqual(Array.from({ length: 20 }, () => undefined));
  });

  it('fetches no keys from this machine or its network, wherever the entry says they are', async () => {
    for (const jwksUri of ['http://127.0.0.1:4000/keys', 'https://127.0.0.1/keys', 'https://10.0.0.1/keys']) {
      const fetchKeys = jest.fn(async () => Response.json({ keys: [KEY_A] }));
      const { issuers } = setup({
        answer: () => customer({ jwks: undefined, jwksUri }),
        deps: { fetchFor: () => fetchKeys },
      });
      const found = await issuers.find(CUSTOMER);
      const keys = found?.keys?.({ alg: 'ES256', kid: 'a' }, { payload: '', signature: '' });
      await expect(keys).rejects.toMatchObject({ reason: 'key_fetch_failed' });
      expect(fetchKeys).not.toHaveBeenCalled();
    }
  });

  const unusable: Array<[string, unknown]> = [
    ['the entry of another issuer', customer({ issuer: 'https://other.idp.example' })],
    ['an entry without keys', customer({ jwks: undefined })],
    ['an entry without a subjectPrefix', customer({ subjectPrefix: undefined })],
    ['a prefix that starts like a configured one', customer({ subjectPrefix: 'acme:' })],
    ['a prefix in a reserved namespace', customer({ subjectPrefix: 'wag:x:' })],
    ["the server's own people", { ...customer(), subjects: 'server' }],
    ['a tenant without an organization', customer({ tenant: 'customer' })],
    ['the tenant of another organization', customer({ tenant: 'acme', organization: 'customer' })],
    ['two ways to say the tenant', customer({ tenant: 'c', tenants: ['c'], organization: 'customer' })],
    ['an entry of another profile', { ...customer(), profile: 'wag' }],
    ['text', 'customer'],
  ];

  it.each(unusable)('refuses %s, and logs why', async (_case, answer) => {
    const configured = [entry({ subjectPrefix: 'acme:', tenants: undefined, tenant: 'acme', organization: 'acme' })];
    const { issuers, logger } = setup({ configured, answer: () => answer as IdJagResolvedEntry });
    expect(await issuers.find(CUSTOMER)).toBeUndefined();
    expect(logger.warn.mock.calls).toEqual([
      [
        'auth.assertionGrants.resolveIssuer answered an entry that cannot be used',
        { issuer: CUSTOMER, problem: expect.any(String) },
      ],
    ]);
  });

  it('does not say that an issuer is gone when its answer cannot be used, and logs that once', async () => {
    let stored: unknown = customer();
    const { issuers, clock, logger } = setup({ answer: () => stored as IdJagResolvedEntry });
    const token = tokenOf(customer());
    expect(await issuers.check(token)).toMatchObject({ state: 'live' });

    stored = customer({ subjectPrefix: undefined });
    for (let round = 0; round < 3; round++) {
      clock.ms += 60_000;
      expect(await issuers.check(token)).toMatchObject({ state: 'unchecked' });
      await expect(issuers.entryOf(CUSTOMER)).rejects.toBeInstanceOf(IdJagIssuerLookupError);
    }
    expect(logger.warn).toHaveBeenCalledTimes(1);

    stored = customer();
    clock.ms += 60_000;
    expect(await issuers.check(token)).toMatchObject({ state: 'live' });
    expect(await issuers.entryOf(CUSTOMER)).toBeDefined();

    stored = customer({ subjectPrefix: undefined });
    clock.ms += 60_000;
    await issuers.find(CUSTOMER);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it('keeps the keys of an entry that the host answers again, until it says that they are elsewhere', async () => {
    let jwksUri = 'https://customer.idp.example/keys';
    let asked = 0;
    const { issuers, clock } = setup({
      answer: () => customer({ jwks: undefined, jwksUri, apps: [`app-${++asked}`] }),
    });
    const keysNow = async () => {
      clock.ms += 60_000;
      return (await issuers.find(CUSTOMER))?.keys;
    };
    const first = await keysNow();
    expect(await keysNow()).toBe(first);
    jwksUri = 'https://keys.customer.example';
    expect(await keysNow()).not.toBe(first);
  });

  it('keeps the newest 5000 entries', async () => {
    const issuerAt = (index: number) => `https://idp-${index}.example`;
    const { issuers, resolveIssuer } = setup({
      answer: (issuer) => customer({ issuer, subjectPrefix: `${issuer}:` }),
    });
    for (let index = 0; index < 5001; index++) await issuers.find(issuerAt(index));

    expect(issuers.entries).toHaveLength(5000);
    expect([0, 1, 5000].map((index) => issuers.keptEntry(issuerAt(index))?.issuer)).toEqual([
      undefined,
      issuerAt(1),
      issuerAt(5000),
    ]);
    await issuers.find(issuerAt(0));
    expect(resolveIssuer).toHaveBeenCalledTimes(5002);
  });

  it('remembers the newest 1000 issuers it does not know', async () => {
    const issuerAt = (index: number) => `https://idp-${index}.example`;
    const { issuers, resolveIssuer } = setup({ answer: () => undefined });
    for (let index = 0; index < 1001; index++) await issuers.find(issuerAt(index));
    resolveIssuer.mockClear();

    for (const index of [1, 1000, 0]) await issuers.find(issuerAt(index));
    expect(resolveIssuer.mock.calls).toEqual([[issuerAt(0)]]);
  });

  it('refuses a tenant auth.tenant would not read back, and logs why', async () => {
    const problem = 'auth.tenant is not set';
    const { issuers, logger } = setup({ deps: { tenantSetupProblem: () => problem } });
    expect(await issuers.find(CUSTOMER)).toBeUndefined();
    expect(logger.warn.mock.calls[0][1]).toEqual({ issuer: CUSTOMER, problem });
  });

  it('takes a samlIssuer with the organization it belongs to, which no other customer may name', async () => {
    const OTHER = 'https://other.idp.example';
    const samlIssuer = 'https://saml.customer.example';
    const stored = new Map([
      [CUSTOMER, customer({ samlIssuer, organization: 'customer' })],
      [OTHER, customer({ issuer: OTHER, subjectPrefix: 'other:', samlIssuer, organization: 'other' })],
    ]);
    const logger = { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() } satisfies AuthLogger;
    const issuers = new IdJagIssuers(
      { issuers: [], resolveIssuer: (issuer) => stored.get(issuer), resolvePerson: () => false },
      entryKey,
      { logger },
    );

    expect(await issuers.find(CUSTOMER)).toBeDefined();
    expect(await issuers.find(OTHER)).toBeUndefined();
    expect(logger.warn.mock.calls[0][1].problem).toContain(`samlIssuer '${samlIssuer}' is set by both`);

    const unnamed = { ...customer({ samlIssuer }), organization: undefined } as unknown as IdJagResolvedEntry;
    const alone = { issuers: [], resolveIssuer: () => unnamed, resolvePerson: () => false as const };
    expect(await new IdJagIssuers(alone, entryKey, { logger }).find(CUSTOMER)).toBeUndefined();
    expect(logger.warn.mock.calls[1][1].problem).toContain('needs the organization');
  });

  it('refuses two aud_tenant values with one tenant, unless resolvePerson says who a person is', async () => {
    const merged = customer({ audTenants: { a: 'acme', b: 'acme' }, organization: 'acme' });
    const { issuers, logger } = setup({ answer: () => merged });
    expect(await issuers.find(CUSTOMER)).toBeUndefined();
    expect(logger.warn.mock.calls[0][1]).toMatchObject({ problem: expect.stringContaining('resolvePerson') });

    const options = { issuers: [], resolveIssuer: () => merged, resolvePerson: () => false as const };
    expect(await new IdJagIssuers(options, entryKey).find(CUSTOMER)).toBeDefined();
  });

  it('keeps the tenants and the prefixes of two answered organizations apart', async () => {
    const entries: Record<string, IdJagResolvedEntry> = {
      [CUSTOMER]: customer({ tenant: 'shared', organization: 'customer' }),
      'https://two.example': customer({ subjectPrefix: 'two:', tenant: 'shared', organization: 'two' }),
      'https://three.example': customer({ subjectPrefix: 'three:', tenant: 'shared', organization: 'customer' }),
      'https://four.example': customer({ subjectPrefix: 'customer:four:' }),
      'https://five.example': customer({ subjectPrefix: 'cust' }),
      'https://six.example': customer({ subjectPrefix: 'customer;' }),
    };
    const { issuers } = setup({ answer: (issuer) => ({ ...entries[issuer], issuer }) });
    const isFound = async (issuer: string) => (await issuers.find(issuer)) !== undefined;
    expect(await isFound(CUSTOMER)).toBe(true);
    expect(await isFound('https://two.example')).toBe(false);
    expect(await isFound('https://three.example')).toBe(true);
    expect(await isFound('https://four.example')).toBe(false);
    expect(await isFound('https://five.example')).toBe(false);
    expect(await isFound('https://six.example')).toBe(true);
  });

  it('refuses an entry with the id of another answered one, until the host says that one changed', async () => {
    const NEXT = 'https://next.idp.example';
    const next = customer({ issuer: NEXT, subjectPrefix: 'a:', id: 'crm' });
    const stored = new Map([
      [CUSTOMER, customer({ id: 'crm' })],
      [NEXT, next],
    ]);
    const { issuers, clock, logger } = setup({ answer: (issuer) => stored.get(issuer) });
    expect(await issuers.find(CUSTOMER)).toBeDefined();
    expect(await issuers.find(NEXT)).toBeUndefined();
    expect(logger.warn.mock.calls[0][1]).toEqual({ issuer: NEXT, problem: "id 'crm' names more than one entry" });

    // Its own issuer keeps the id when the rest of the entry changes
    stored.set(CUSTOMER, customer({ id: 'crm', apps: ['crm'] }));
    clock.ms += 60_000;
    expect((await issuers.find(CUSTOMER))?.entry).toEqual(stored.get(CUSTOMER));
    stored.set(CUSTOMER, customer({ id: 'crm-old' }));
    clock.ms += 60_000;
    expect((await issuers.find(NEXT))?.entry).toEqual(next);
  });

  it('gives the prefix and tenant of a provider the customer replaced to the new one, once the old answer is a minute old', async () => {
    const NEXT = 'https://next.idp.example';
    const fields = { tenant: 'customer', organization: 'customer' };
    const stored = new Map([[CUSTOMER, customer(fields)]]);
    const { issuers, clock } = setup({ answer: (issuer) => stored.get(issuer) });
    expect(await issuers.find(CUSTOMER)).toBeDefined();

    stored.set(NEXT, customer({ ...fields, issuer: NEXT }));
    clock.ms += 60_000;
    expect(await issuers.find(NEXT)).toBeUndefined();
    stored.delete(CUSTOMER);
    clock.ms += 10_000;
    expect(await issuers.find(NEXT)).toBeDefined();
  });

  it('keeps an entry for its minute, and does not ask about it for another one that wants its prefix', async () => {
    const NEXT = 'https://next.idp.example';
    const stored = new Map([[CUSTOMER, customer()]]);
    const { issuers, resolveIssuer } = setup({ answer: (issuer) => stored.get(issuer) });
    await issuers.find(CUSTOMER);

    stored.delete(CUSTOMER);
    stored.set(NEXT, customer({ issuer: NEXT }));
    expect(await issuers.find(NEXT)).toBeUndefined();
    expect(resolveIssuer.mock.calls).toEqual([[CUSTOMER], [NEXT]]);
  });

  it('counts the minute of an entry from when it was asked for, also when another one was asked for since', async () => {
    const NEXT = 'https://next.idp.example';
    const stored = new Map([[CUSTOMER, customer()]]);
    const { issuers, clock } = setup({
      answer: async (issuer) => {
        const found = stored.get(issuer);
        // The next provider is removed while the host looks for the one it replaced
        if (found === undefined) {
          clock.ms += 4_000;
          stored.delete(NEXT);
        }
        return found;
      },
    });
    await issuers.find(CUSTOMER);
    stored.delete(CUSTOMER);
    stored.set(NEXT, customer({ issuer: NEXT }));

    clock.ms += 60_000;
    expect(await issuers.find(NEXT)).toBeDefined();
    clock.ms += 55_999;
    expect(await issuers.find(NEXT)).toBeDefined();
    clock.ms += 1;
    expect(await issuers.find(NEXT)).toBeUndefined();
  });

  it('keeps one of two entries that the host answered at once with one tenant for two organizations', async () => {
    const answer = async (issuer: string) =>
      customer({ issuer, subjectPrefix: `${issuer}:`, tenant: 'shared', organization: issuer });
    const { issuers } = setup({ answer });
    const found = await Promise.all([issuers.find('https://one.example'), issuers.find('https://two.example')]);
    expect(found.filter((each) => each !== undefined)).toHaveLength(1);
  });

  it('lets a stored owner stay while the issuer of their token has an entry, whatever changed in it', async () => {
    let stored: IdJagResolvedEntry | undefined = customer({ apps: ['crm'] });
    const { issuers, clock } = setup({ answer: () => stored });
    const owner = { claims: { sub: 'U1' }, idJagEntry: { issuer: CUSTOMER, entry: 'another-state' } };
    expect(await issuers.checkOwner(owner)).toEqual({ mayStay: true, entry: stored });
    // One that signed in, and one stored before owners named their entry
    expect(await issuers.checkOwner({ claims: { sub: 'dana' } })).toEqual({ mayStay: true });
    expect(await issuers.checkOwner({ claims: tokenOf(customer()) })).toEqual({ mayStay: false });

    stored = undefined;
    clock.ms += 60_000;
    expect(await issuers.checkOwner(owner)).toEqual({ mayStay: false });
  });

  it('answers the entry that says which tenants a token may name, and none while the host cannot say', async () => {
    let stored: unknown = customer({ tenants: ['one'], organization: 'customer' });
    const { issuers, clock } = setup({ answer: () => stored as IdJagResolvedEntry });
    const token = tokenOf(customer({ tenants: ['one'], organization: 'customer' }));
    expect(await issuers.check(token)).toEqual({ state: 'live', entry: stored });

    stored = customer({ tenants: ['two'], organization: 'customer' });
    clock.ms += 60_000;
    expect(await issuers.check(token)).toEqual({ state: 'ended', entry: stored });
    expect(await issuers.entryOf(CUSTOMER)).toEqual(stored);
    expect(issuers.keptEntry(CUSTOMER)).toEqual(stored);

    stored = 'customer';
    clock.ms += 60_000;
    expect(await issuers.check(token)).toEqual({ state: 'unchecked' });
  });

  describe('an answer that cannot be used', () => {
    const NEXT = 'https://next.idp.example';
    const theirs = { tenant: 'customer', organization: 'customer' };

    it.each<[string, unknown]>([
      ['is no entry', 'customer'],
      ['names another prefix, and a tenant without its organization', customer({ subjectPrefix: 'c:', tenant: 'c' })],
    ])('leaves the prefix and the tenant to the issuer that had them, when it %s', async (_case, answer) => {
      for (const isAskedAgain of [true, false]) {
        const stored = new Map<string, unknown>([[CUSTOMER, customer(theirs)]]);
        const { issuers, clock } = setup({ answer: (issuer) => stored.get(issuer) as IdJagResolvedEntry });
        expect(await issuers.find(CUSTOMER)).toBeDefined();

        stored.set(CUSTOMER, answer);
        stored.set(NEXT, customer({ ...theirs, issuer: NEXT }));
        clock.ms += 60_000;
        if (isAskedAgain) expect(await issuers.find(CUSTOMER)).toBeUndefined();
        expect(await issuers.find(NEXT)).toBeUndefined();

        // Until the host says that the issuer has another entry, or none
        stored.set(CUSTOMER, isAskedAgain ? undefined : customer({ subjectPrefix: 'c:' }));
        clock.ms += 10_000;
        expect(await issuers.find(NEXT)).toBeDefined();
      }
    });
  });

  it('counts a question as asked until the host answered it, a minute at most', async () => {
    jest.useFakeTimers();
    try {
      const waiting: Array<() => void> = [];
      const answer = () => new Promise<undefined>((resolve) => waiting.push(() => resolve(undefined)));
      const { issuers, resolveIssuer, clock } = setup({ answer });
      const ask = (index: number) => issuers.find(`https://idp-${index}.example`);
      const whyRefused = (index: number) => ask(index).then(String, (error: Error) => error.message);
      const givenUp = Promise.allSettled(Array.from({ length: 20 }, (_, index) => ask(index)));
      await jest.advanceTimersByTimeAsync(5000);
      expect((await givenUp).every(({ status }) => status === 'rejected')).toBe(true);

      // Nobody waits any more, but the host still works on all twenty
      await expect(ask(20)).rejects.toThrow('too many unknown issuers');
      waiting[0]();
      await jest.advanceTimersByTimeAsync(0);
      const next = whyRefused(21);
      await expect(ask(22)).rejects.toThrow('too many unknown issuers');
      expect(resolveIssuer).toHaveBeenCalledTimes(21);
      await jest.advanceTimersByTimeAsync(5000);
      expect(await next).toContain('resolveIssuer failed');

      clock.ms += 59_999;
      await expect(ask(23)).rejects.toThrow('too many unknown issuers');
      clock.ms += 1;
      const last = whyRefused(24);
      await jest.advanceTimersByTimeAsync(5000);
      expect(await last).toContain('resolveIssuer failed');
      expect(resolveIssuer).toHaveBeenCalledTimes(22);
    } finally {
      jest.useRealTimers();
    }
  });
});
