/**
 * `remoteAuth: { mode: 'enterprise' }`: each person who signed in here signs in at the remote as themselves. No person
 * ever gets another person's token, tenant, session or list, and nobody else gets one at all.
 */
import { createMockLogger } from '../../__test-utils__/fixtures/flow.fixtures';
import { waitFor } from '../../__test-utils__/helpers/async.helpers';
import {
  codeOf,
  enterpriseAuth,
  EnterpriseWorld,
  nameOf,
  REMOTE,
  REMOTE_AS,
  type Person,
} from '../../__test-utils__/helpers/enterprise-remote.helpers';
import type { RemoteEnterpriseAuthConfig } from '../../common/metadata/app.metadata';
import { McpError } from '../../errors/mcp.error';
import { RemoteAuthError } from '../../errors/remote.errors';
import { McpClientService } from '../mcp-client.service';
import { providerSignInProofs } from '../provider-sign-in-proofs';

const ada: Person = { sub: 'ada' };
const grace: Person = { sub: 'grace' };

describe.each(['legacy', '2026-07-28'] as const)('an enterprise remote on protocol %s', (protocolVersion) => {
  let world: EnterpriseWorld;
  let service: McpClientService;
  const logger = createMockLogger();

  beforeEach(() => {
    jest.clearAllMocks();
    world = new EnterpriseWorld();
    world.stateless = protocolVersion === '2026-07-28';
    jest.spyOn(globalThis, 'fetch').mockImplementation(world.fetch);
  });

  afterEach(async () => {
    await service.dispose();
    jest.restoreAllMocks();
    expect(world.mixUps).toEqual([]);
  });

  async function connect(auth: Partial<RemoteEnterpriseAuthConfig> = {}) {
    service = new McpClientService(logger, { enableRetry: false });
    await service.connect({
      appId: 'mail',
      name: 'mail',
      transportType: 'http',
      url: REMOTE,
      transportOptions: { fallbackToSSE: false, protocolVersion },
      auth: enterpriseAuth(auth),
      signInProofs: providerSignInProofs({ auth: world.auth }),
    });
  }

  type Caller = Awaited<ReturnType<EnterpriseWorld['signIn']>>;
  const call = async (caller: Caller | undefined, tool = 'whoami') => {
    const result = await service.callTool('mail', tool, {}, { authInfo: caller });
    return (result.content as Array<{ text: string }>)[0].text;
  };
  const toolsOf = async (caller: Caller) =>
    (await service.capabilitiesFor('mail', caller, 60_000)).tools.map(({ name }) => name);
  /** Holds the answers of the remote's token endpoint until `release`. */
  const holdTokens = () => {
    let release = () => undefined as void;
    const held = new Promise<void>((resolve) => (release = resolve));
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input instanceof Request ? input.url : input) === `${REMOTE_AS}/token`) await held;
      return world.fetch(input, init);
    });
    return { release };
  };
  const loggedText = () =>
    JSON.stringify(
      Object.values(logger)
        .filter((method) => jest.isMockFunction(method))
        .flatMap((method) => (method as unknown as jest.Mock).mock.calls),
    );

  it('contacts nobody before a person calls', async () => {
    await connect();
    expect([world.sent, world.unsigned]).toEqual([[], []]);
    expect(service.isConnected('mail')).toBe(true);
    expect(service.getCapabilities('mail')?.tools).toEqual([]);
  });

  it('gives two people their own token, session and list, however their calls overlap', async () => {
    await connect();
    const [a, g] = [await world.signIn(ada), await world.signIn(grace)];

    await expect(Promise.all([call(a), call(g), call(a), call(g), toolsOf(a), toolsOf(g)])).resolves.toEqual([
      'ada reads whoami',
      'grace reads whoami',
      'ada reads whoami',
      'grace reads whoami',
      ['whoami', 'only-ada'],
      ['whoami', 'only-grace'],
    ]);
    expect([world.issuedTo(ada), world.issuedTo(grace)]).toEqual([1, 1]);
  });

  it('keeps two people apart whom two tenants give the same subject', async () => {
    await connect();
    const [acme, umbrella] = [
      { sub: 'u1', tenant: 'acme' },
      { sub: 'u1', tenant: 'umbrella' },
    ];
    const [a, u] = [await world.signIn(acme), await world.signIn(umbrella)];

    await expect(Promise.all([call(a), call(u), toolsOf(a), toolsOf(u)])).resolves.toEqual([
      'u1@acme reads whoami',
      'u1@umbrella reads whoami',
      ['whoami', 'only-u1-acme'],
      ['whoami', 'only-u1-umbrella'],
    ]);
    expect([world.issuedTo(acme), world.issuedTo(umbrella)]).toEqual([1, 1]);
  });

  it('gives each sign-in of one person a token of its own, and ends one without the other', async () => {
    await connect();
    const [laptop, phone] = [await world.signIn(ada, 'laptop'), await world.signIn(ada, 'phone')];
    await Promise.all([call(laptop), call(phone)]);
    expect(world.issuedTo(ada)).toBe(2);

    await world.signOut(laptop);
    world.sent.length = 0;
    await expect(call(laptop)).rejects.toThrow('sign in again');
    await expect(call(phone)).resolves.toBe('ada reads whoami');
    expect(world.sent.filter((request) => request !== 'remote DELETE ada')).toEqual(['remote tools/call ada']);
    expect(world.issuedTo(ada)).toBe(2);
  });

  it('forgets the token, the session and the list with the sign-in', async () => {
    await connect();
    const caller = await world.signIn(ada);
    await toolsOf(caller);
    await world.signOut(caller);
    await expect(toolsOf(caller)).rejects.toBeInstanceOf(RemoteAuthError);
    if (protocolVersion === 'legacy') await waitFor(() => world.sent.includes('remote DELETE ada'));

    // The same sign-in kept again starts from nothing
    await world.signIn(ada);
    await toolsOf(caller);
    expect(world.issuedTo(ada)).toBe(2);
  });

  it('forgets them when the client ends its session', async () => {
    await connect();
    const [a, g] = [await world.signIn(ada), await world.signIn(grace)];
    await Promise.all([call(a), call(g)]);
    service.endClientSession(a.sessionId);
    await Promise.all([call(a), call(g)]);
    expect([world.issuedTo(ada), world.issuedTo(grace)]).toEqual([2, 1]);
  });

  it('forgets the token when the client ends its session, also after the session at the remote was closed', async () => {
    await connect({ maxSessions: 1 });
    const [a, g] = [await world.signIn(ada), await world.signIn(grace)];
    await call(a);
    await call(g);
    service.endClientSession(a.sessionId);
    await call(a);
    expect([world.issuedTo(ada), world.issuedTo(grace)]).toEqual([2, 1]);
  });

  it('ends a sign-in that runs when the client ends its session, and keeps nothing of it', async () => {
    await connect();
    const caller = await world.signIn(ada);
    const { release } = holdTokens();
    const first = call(caller).catch((error: unknown) => error);
    await waitFor(() => world.sent.includes('idp'));

    service.endClientSession(caller.sessionId);
    release();
    expect(await first).toMatchObject({ signIn: 'ended' });
    expect(world.sent).toEqual(['idp', 'as']);
    await call(caller);
    expect(world.issuedTo(ada)).toBe(2);
  });

  describe('when one of several client sessions of a person ends', () => {
    const outcomeOf = <T>(work: Promise<T>) => work.catch((error: RemoteAuthError) => error.signIn);

    it.each(['AB', 'ABA', 'BAA', 'ABAA'])(
      'goes on for the other that waits for the same sign-in: %s',
      async (order) => {
        await connect();
        const person = await world.signIn(ada);
        const { release } = holdTokens();
        const calls = [...order].map((sessionId) => outcomeOf(call({ ...person, sessionId })));
        await waitFor(() => world.sent.includes('idp'));
        service.endClientSession('A');
        release();

        expect((await Promise.all(calls))[order.indexOf('B')]).toBe('ada reads whoami');
        service.endClientSession('B');
        const issued = world.issuedTo(ada);
        await call({ ...person, sessionId: 'B' });
        expect(world.issuedTo(ada)).toBe(issued + 1);
      },
    );

    it('goes on for the other that waits for the same list', async () => {
      await connect();
      const person = await world.signIn(ada);
      await call({ ...person, sessionId: 'A' });
      let release = () => undefined as void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let lists = 0;
      jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const request = new Request(input instanceof Request ? input.clone() : String(input), init);
        const isFirstList = (await request.text()).includes('"tools/list"') && ++lists === 1;
        if (!isFirstList) return world.fetch(input, init);
        await held;
        world.endTokens();
        return world.fetch(input, init);
      });
      const listed = ['A', 'B', 'A'].map((sessionId) => outcomeOf(toolsOf({ ...person, sessionId })));
      await waitFor(() => lists === 1);
      service.endClientSession('A');
      release();

      expect(await Promise.all(listed)).toEqual(['ended', ['whoami', 'only-ada'], 'ended']);
    });

    it('asks nothing more for a person who signed out', async () => {
      await connect();
      const person = await world.signIn(ada);
      const { release } = holdTokens();
      const calls = ['A', 'B'].map((sessionId) => outcomeOf(call({ ...person, sessionId })));
      await waitFor(() => world.sent.includes('idp'));
      await world.signOut(person);
      release();

      expect(await Promise.all(calls)).toEqual(['ended', 'ended']);
      expect(world.sent.filter((request) => request.startsWith('remote'))).toEqual([]);
    });
  });

  it('uses no token that arrives after the sign-in here has ended', async () => {
    await connect();
    const caller = await world.signIn(ada, 'one', { endsIn: 30 });
    const now = Date.now.bind(Date);
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const answer = await world.fetch(input, init);
      if (world.sent.includes('as')) jest.spyOn(Date, 'now').mockImplementation(() => now() + 31_000);
      return answer;
    });

    await expect(call(caller)).rejects.toMatchObject({ signIn: 'expired' });
    expect(world.sent).toEqual(['idp', 'as']);
  });

  it('asks once for a new token when it ends while two calls run, and repeats each call once', async () => {
    await connect();
    const caller = await world.signIn(ada);
    await call(caller);
    world.endTokens();
    world.sent.length = 0;

    await expect(Promise.all([call(caller), call(caller)])).resolves.toEqual(['ada reads whoami', 'ada reads whoami']);
    expect(world.issuedTo(ada)).toBe(2);
    expect(world.sent.filter((request) => request === 'remote tools/call nobody')).toHaveLength(0);
    expect(world.sent.filter((request) => request === 'remote tools/call ada')).toHaveLength(4);
  });

  it('renews a token before it ends, and lets calls that run finish with the old one', async () => {
    world.tokenSeconds = 40;
    await connect();
    const caller = await world.signIn(ada);
    let release = () => undefined as void;
    world.holdCalls = new Promise<void>((resolve) => (release = resolve));
    const running = [call(caller), call(caller)];
    await waitFor(() => world.sent.filter((request) => request === 'remote tools/call ada').length === 2);

    const later = Date.now() + 35_000;
    jest.spyOn(Date, 'now').mockImplementation(() => later);
    world.holdCalls = undefined;
    await expect(call(caller)).resolves.toBe('ada reads whoami');
    release();
    await expect(Promise.all(running)).resolves.toEqual(['ada reads whoami', 'ada reads whoami']);
    expect(world.issuedTo(ada)).toBe(2);
  });

  it('repeats a refused request once with a new token, and then asks for no other one for a while', async () => {
    await connect();
    const caller = await world.signIn(ada);
    await call(caller);
    world.remoteRefuses = true;
    world.sent.length = 0;

    await expect(call(caller)).rejects.toBeInstanceOf(RemoteAuthError);
    expect(world.sent).toEqual(['remote tools/call ada', 'idp', 'as', 'remote tools/call ada']);
    await expect(call(caller)).rejects.toBeInstanceOf(RemoteAuthError);
    expect(world.sent.filter((request) => request === 'idp')).toHaveLength(1);

    // Another person is not held up by it
    world.remoteRefuses = false;
    await expect(call(await world.signIn(grace))).resolves.toBe('grace reads whoami');
  });

  it.each([
    ['somebody else', { sub: 'grace' }],
    ['another tenant', { tenant: 'umbrella' }],
    ['no tenant', { tenant: undefined }],
    ['another audience', { aud: 'https://other-as.example' }],
    ['another client', { client_id: 'other-client' }],
    ['another resource', { resource: 'https://other.example/mcp' }],
    ['another issuer', { iss: 'https://other-idp.example' }],
    ['the past', { exp: 1 }],
  ])('drops an ID-JAG for %s and presents it nowhere', async (_case, claims) => {
    await connect();
    world.idJagClaims = claims;
    const caller = await world.signIn({ sub: 'ada', tenant: 'acme' });
    await expect(call(caller)).rejects.toBeInstanceOf(RemoteAuthError);
    await expect(toolsOf(caller)).rejects.toBeInstanceOf(RemoteAuthError);
    expect(new Set(world.sent)).toEqual(new Set(['idp']));
  });

  it('takes the subject an identity provider of pairwise subjects names, when the option says so', async () => {
    await connect({ idp: { ...enterpriseAuth().idp, pairwiseSubjects: true } });
    world.idJagClaims = { sub: 'pairwise-7' };
    await expect(call(await world.signIn(ada))).resolves.toBe('pairwise-7 reads whoami');
  });

  it.each([
    ['no caller', () => undefined],
    ['a caller without a token', (caller: Caller) => ({ ...caller, token: undefined })],
    ['an anonymous caller', (caller: Caller) => withPrincipal(caller, { kind: 'anonymous', sub: 'ada' })],
    ['a machine', (caller: Caller) => withPrincipal(caller, { kind: 'machine', sub: 'ada' })],
    ['a caller nobody verified', (caller: Caller) => withPrincipal(caller, undefined)],
    ['a workload', (caller: Caller) => withClaims(caller, { sub: 'wag:builds' })],
    ['a client itself', (caller: Caller) => withClaims(caller, { sub: 'client:gateway' })],
    ['an anonymous subject', (caller: Caller) => withClaims(caller, { sub: 'anon:1' })],
    ['a person another server signed in', (caller: Caller) => withClaims(caller, { id_jag: { iss: 'x', entry: 'y' } })],
    ['a user a host names beside the token', (caller: Caller) => withExtra(caller, { userId: 'grace' })],
    ['a sign-in that has ended', (caller: Caller) => ({ ...caller, expiresAt: Math.floor(Date.now() / 1000) - 1 })],
  ])('refuses %s before anything is sent', async (_case, change) => {
    await connect();
    const caller = change(await world.signIn(ada)) as Caller | undefined;
    await expect(call(caller)).rejects.toBeInstanceOf(RemoteAuthError);
    await expect(service.readResource('mail', 'mail://ada/inbox', { authInfo: caller })).rejects.toBeInstanceOf(
      RemoteAuthError,
    );
    await expect(service.getPrompt('mail', 'greet-ada', {}, { authInfo: caller })).rejects.toBeInstanceOf(
      RemoteAuthError,
    );
    await expect(service.capabilitiesFor('mail', caller, 0)).rejects.toBeInstanceOf(RemoteAuthError);
    expect([world.sent, world.unsigned]).toEqual([[], []]);
  });

  it('refuses a person whose sign-in kept nothing, and one it was kept from another provider for', async () => {
    await connect();
    await expect(call(await world.signIn(ada, 'one', { keep: false }))).rejects.toThrow('sign in again');
    await expect(call(await world.signIn(grace, 'one', { idToken: { iss: 'https://other.example' } }))).rejects.toThrow(
      'sign in again',
    );
    expect(world.sent).toEqual([]);
  });

  it.each(['login_required', 'interaction_required', 'insufficient_user_authentication'])(
    'says to sign in again after %s, and repeats nothing the provider said',
    async (error) => {
      await connect();
      world.idpRefuses = error;
      const refusal = await call(await world.signIn(ada)).catch((reason: Error) => reason);
      expect(refusal).toBeInstanceOf(RemoteAuthError);
      expect((refusal as Error).message).toContain('sign in again');
      expect((refusal as Error).message).not.toContain('secret-detail');
    },
  );

  it('says that the sign-in failed after any other refusal', async () => {
    await connect();
    world.asRefuses = 'invalid_grant';
    const refusal = (await call(await world.signIn(ada)).catch((reason: Error) => reason)) as Error;
    expect(refusal.message).toBe('Authentication failed for remote server "mail": the sign-in there failed');
    world.asRefuses = undefined;
  });

  it('takes a Bearer token only', async () => {
    await connect();
    world.tokenAnswer = { token_type: 'DPoP' };
    await expect(call(await world.signIn(ada))).rejects.toBeInstanceOf(RemoteAuthError);
    expect(world.sent).toEqual(['idp', 'as']);
  });

  it('asks for the remote it is configured for, and redeems where the remote says', async () => {
    await connect({ scope: 'mail.read' });
    await call(await world.signIn(ada));
    expect(Object.fromEntries(world.forms.idp[0])).toMatchObject({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      requested_token_type: 'urn:ietf:params:oauth:token-type:id-jag',
      subject_token_type: 'urn:ietf:params:oauth:token-type:id_token',
      audience: 'https://as.example',
      resource: REMOTE,
      scope: 'mail.read',
    });
    expect(Object.fromEntries(world.forms.as[0])).toMatchObject({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      resource: REMOTE,
    });
  });

  it.each([
    [
      'the remote names another authorization server',
      'resourceMetadata',
      { authorization_servers: ['https://b.example'] },
    ],
    ['the remote names another resource', 'resourceMetadata', { resource: 'https://b.example/mcp' }],
    ['the metadata is of another issuer', 'asMetadata', { issuer: `https://as.example/` }],
    ['the server lists other profiles only', 'asMetadata', { authorization_grant_profiles_supported: ['urn:other'] }],
  ] as const)('asks for nothing when %s', async (_case, metadata, change) => {
    await connect();
    world[metadata] = change;
    await expect(call(await world.signIn(ada))).rejects.toBeInstanceOf(RemoteAuthError);
    expect(world.sent).toEqual([]);
  });

  it('goes on when the server lists no profiles, and warns once', async () => {
    await connect();
    world.asMetadata = { authorization_grant_profiles_supported: undefined };
    await Promise.all([call(await world.signIn(ada)), call(await world.signIn(grace))]);
    expect(loggedText().match(/lists no grant profiles/g)).toHaveLength(1);
  });

  it('reads the metadata again after an hour, so a remote that names another server signs nobody in', async () => {
    const start = Date.now();
    await connect();
    const [first, second] = [
      await world.signIn(ada, 'one', { endsIn: 9000 }),
      await world.signIn(grace, 'one', { endsIn: 9000 }),
    ];
    await call(first);
    world.resourceMetadata = { authorization_servers: ['https://b.example'] };
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start + 59 * 60_000);
    await expect(call(second)).resolves.toContain('grace');
    expect(world.metadataReads).toBe(1);

    clock.mockReturnValue(start + 61 * 60_000);
    await expect(call(await world.signIn({ sub: 'edsger' }))).rejects.toThrow(RemoteAuthError);
    expect(world.metadataReads).toBe(2);
    expect(world.issuedTo({ sub: 'edsger' })).toBe(0);
  });

  it('finds a token endpoint that moved, without a restart', async () => {
    const start = Date.now();
    await connect();
    await call(await world.signIn(ada));
    world.tokenPath = '/v2/token';
    const caller = await world.signIn(grace);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start + 90_000);
    await expect(call(caller)).rejects.toThrow(RemoteAuthError);
    clock.mockReturnValue(start + 92_000);
    await expect(call(caller)).resolves.toContain('grace');
    expect(world.metadataReads).toBe(2);
  });

  it('uses what subjectToken returns, for the person it names', async () => {
    const subjectToken = jest.fn(async (authInfo: { user?: { sub?: string } }) => ({
      token: Buffer.from('saml').toString('base64url'),
      type: 'saml2' as const,
      subject: authInfo.user?.sub,
    }));
    await connect({ subjectToken: subjectToken as never });
    const saml = `x.${Buffer.from(JSON.stringify({ sub: 'ada' })).toString('base64url')}.y`;
    subjectToken.mockResolvedValue({ token: saml, type: 'saml2', subject: 'ada' });
    await expect(call(await world.signIn(ada, 'one', { keep: false }))).resolves.toBe('ada reads whoami');
    expect(world.forms.idp[0].get('subject_token_type')).toBe('urn:ietf:params:oauth:token-type:saml2');

    subjectToken.mockResolvedValue({ token: saml, type: 'saml2', subject: 'grace' });
    await expect(call(await world.signIn(grace, 'one', { keep: false }))).rejects.toBeInstanceOf(RemoteAuthError);
    subjectToken.mockResolvedValue({ token: saml, type: 'saml2', subject: undefined });
    await expect(call(await world.signIn({ sub: 'eve' }, 'one', { keep: false }))).rejects.toBeInstanceOf(
      RemoteAuthError,
    );
    expect(world.issuedTokens()).toHaveLength(1);
  });

  it.each<[string, () => Promise<undefined>]>([
    ['has no proof any more', async () => undefined],
    ['fails', () => Promise.reject(new Error('database at 10.1.2.3 is down'))],
  ])('ends the token of a person for whom subjectToken %s, before it is used again', async (_case, answer) => {
    const subject = (sub: string) => async () => ({
      token: codeOf({ sub }),
      type: 'refresh_token' as const,
      subject: sub,
    });
    const subjectToken = jest.fn<Promise<unknown>, []>(subject('ada'));
    await connect({ subjectToken: subjectToken as never });
    const caller = await world.signIn(ada, 'one', { keep: false });
    await expect(call(caller)).resolves.toBe('ada reads whoami');

    const callsBefore = world.sent.filter((request) => request.includes('tools/call')).length;
    subjectToken.mockImplementation(answer);
    const refusal = (await call(caller).catch((reason: Error) => reason)) as McpError;
    expect(refusal).toBeInstanceOf(RemoteAuthError);
    expect(refusal.getPublicMessage()).not.toContain('10.1.2.3');
    expect(world.sent.filter((request) => request.includes('tools/call'))).toHaveLength(callsBefore);

    subjectToken.mockImplementation(subject('ada'));
    await expect(call(caller)).resolves.toBe('ada reads whoami');
    expect(world.issuedTo(ada)).toBe(2);
  });

  it('tells a person nothing of the network when the remote is down, and serves them once it is back', async () => {
    await connect();
    const caller = await world.signIn(ada);
    world.remoteIsDown = true;
    for (const failing of [toolsOf(caller), call(caller)]) {
      const failure = (await failing.catch((reason: Error) => reason)) as McpError;
      expect(failure).toBeInstanceOf(McpError);
      expect(failure.getPublicMessage()).not.toContain('10.1.2.3');
    }
    world.remoteIsDown = false;
    await expect(toolsOf(caller)).resolves.toEqual(['whoami', 'only-ada']);
    await expect(call(caller)).resolves.toBe('ada reads whoami');
  });

  it('writes no token, ID-JAG or secret to the log or an error', async () => {
    await connect();
    const caller = await world.signIn(ada);
    await call(caller);
    world.asRefuses = 'invalid_grant';
    world.endTokens();
    const refusal = (await call(caller).catch((reason: Error) => reason)) as Error;
    const secrets = [
      caller.token,
      String(world.forms.idp[0].get('subject_token')),
      ...world.forms.as.map((form) => String(form.get('assertion'))),
      ...world.issuedTokens(),
      'idp-secret',
      'remote-secret',
    ];
    const written = `${loggedText()}${refusal.message}${refusal.stack}${JSON.stringify(refusal)}`;
    expect(secrets.filter((secret) => written.includes(secret))).toEqual([]);
  });

  it('keeps at most maxSessions sessions, and signs a person in again whose session was closed', async () => {
    await connect({ maxSessions: 1 });
    const [a, g] = [await world.signIn(ada), await world.signIn(grace)];
    await call(a);
    await call(g);
    await expect(call(a)).resolves.toBe('ada reads whoami');
    // The token outlives the session
    expect(world.issuedTo(ada)).toBe(1);
  });

  it('tells the remote that it signs people in through their organization', async () => {
    await connect();
    await call(await world.signIn(ada));
    expect(world.clientCapabilities[0]).toMatchObject({
      extensions: { 'io.modelcontextprotocol/enterprise-managed-authorization': {} },
    });
  });
});

function withExtra(caller: object, extra: Record<string, unknown>) {
  return { ...caller, extra: { ...(caller as { extra: object }).extra, ...extra } };
}

function withPrincipal(caller: object, principal: Record<string, unknown> | undefined) {
  return withExtra(caller, { principal });
}

function withClaims(caller: object, claims: Record<string, unknown>) {
  const user = { ...(caller as { user: object }).user, ...claims };
  return { ...withExtra(caller, { user, principal: { kind: 'person', sub: String(claims['sub'] ?? 'ada') } }), user };
}
