import {
  AuthoritiesContextBuilder,
  AuthoritiesEngine,
  AuthoritiesEvaluatorRegistry,
  AuthoritiesProfileRegistry,
  qualifiedSubject,
  type AuthPrincipal,
} from '@frontmcp/auth';
import { type AuthInfo } from '@frontmcp/protocol';

import { type EventEntry, type ScopeEntry } from '../../common';
import {
  AuthorizationRequiredError,
  CalledToolError,
  PublicMcpError,
  RemoteAuthError,
  ToolCredentialsRequiredError,
} from '../../errors';
import { sessionCallerOf } from '../../notification/notification.service';
import { ownerIdentityOf } from '../event-owner';
import { mayKeepOwner, reauthorizeOwner, reauthorizeSubscriber, streamOwnerCheck } from '../event-reauthorization';
import { eventSubscriberOf } from '../event-subscriber';

const IDP = 'https://idp.example.com';
const PARTNER = 'https://partner.example.com';

/** The auth info of a caller's own request. */
function callerOf(
  user: Record<string, unknown>,
  principal?: AuthPrincipal,
  named?: { principalIssuer?: string; tenant?: string },
): Partial<AuthInfo> {
  return {
    token: 'a-bearer-token',
    clientId: String(user['sub']),
    scopes: [],
    user,
    extra: { user, ...(principal && { principal }), ...named },
  } as unknown as Partial<AuthInfo>;
}

/** What the check of a stored subscription reads of it. */
function recordOf(authInfo: Partial<AuthInfo>, builder?: AuthoritiesContextBuilder) {
  const identity = eventSubscriberOf(authInfo, builder);
  if (!identity) throw new Error('the caller cannot own a subscription');
  const owner = ownerIdentityOf(authInfo, identity.subscriber);
  return { id: 'sub_1', arguments: { feed: 'news' }, ...identity, owner };
}

function eventWith(rule?: unknown, authorize?: () => void): EventEntry {
  return { getAuthorities: () => rule, create: () => ({ authorize }) } as unknown as EventEntry;
}

/** A scope without a request context, whose authorities `builder` feeds. */
function scopeWith(builder?: AuthoritiesContextBuilder): ScopeEntry {
  const engine = new AuthoritiesEngine(new AuthoritiesProfileRegistry(), new AuthoritiesEvaluatorRegistry());
  return {
    ...(builder && { authoritiesEngine: engine, authoritiesContextBuilder: builder }),
    providers: { tryGet: () => undefined, get: () => undefined },
  } as unknown as ScopeEntry;
}

describe('the check of a subscriber again', () => {
  const ada = callerOf({ iss: IDP, sub: 'ada' });

  describe('when authorize() is told that credentials are missing', () => {
    const missingToken = new RemoteAuthError('crm', 'the caller has no token to forward');
    const errors: Array<[string, Error]> = [
      ['a remote server', missingToken],
      ['an app to authorize', new AuthorizationRequiredError({ appId: 'crm', toolId: 'crm:access' })],
      ['a provider to connect', new ToolCredentialsRequiredError({ toolId: 'crm_access', providers: ['crm'] })],
      ['a tool it calls', new CalledToolError('crm_access', missingToken)],
      ['a tool that tool calls', new CalledToolError('access', new CalledToolError('crm_access', missingToken))],
    ];
    const askedBy = (error: Error) =>
      eventWith(undefined, () => {
        throw error;
      });

    it.each(errors)('by %s, has no answer for a stored owner, whose token is not kept', async (_label, error) => {
      const check = await reauthorizeOwner({ scope: scopeWith(), record: recordOf(ada), event: askedBy(error) });

      expect(check).toEqual({ outcome: 'failed', error });
    });

    it.each(errors)('by %s, refuses a reader who is asked with their own token', async (_label, error) => {
      const { subscriber } = recordOf(ada);
      const reader = { scope: scopeWith(), subscriber, arguments: {}, authInfo: ada };

      const check = await reauthorizeSubscriber({ ...reader, event: askedBy(error) });

      expect(check).toEqual({ outcome: 'refused', reason: error.message });
    });

    it('takes any other public error of a tool as a refusal', async () => {
      const error = new CalledToolError('crm_access', new PublicMcpError('the account is closed'));

      const check = await reauthorizeOwner({ scope: scopeWith(), record: recordOf(ada), event: askedBy(error) });

      expect(check).toEqual({ outcome: 'refused', reason: error.message });
    });
  });

  describe('against the rule of its event', () => {
    const forKind = (kind: string) => eventWith({ attributes: { match: { 'user.principal': kind } } });
    const callers: Array<[string, Partial<AuthInfo>]> = [
      ['person', ada],
      ['machine', callerOf({ iss: IDP, sub: 'billing', client_id: 'billing' })],
      ['machine', callerOf({ iss: IDP, sub: 'robot-7' }, { kind: 'machine', sub: 'robot-7' } as AuthPrincipal)],
    ];

    it.each(callers)('has the principal of a stored owner (%s)', async (kind, caller) => {
      const builder = new AuthoritiesContextBuilder();
      const [scope, record] = [scopeWith(builder), recordOf(caller, builder)];
      const other = kind === 'person' ? 'machine' : 'person';

      expect((await reauthorizeOwner({ scope, record, event: forKind(kind) })).outcome).toBe('granted');
      expect((await reauthorizeOwner({ scope, record, event: forKind(other) })).outcome).toBe('refused');
    });

    it.each(callers)("has the principal of a session's caller (%s)", async (kind, caller) => {
      const builder = new AuthoritiesContextBuilder();
      const { subscriber } = recordOf(caller, builder);
      const session = { scope: scopeWith(builder), subscriber, arguments: {}, authInfo: sessionCallerOf(caller) };

      expect((await reauthorizeSubscriber({ ...session, event: forKind(kind) })).outcome).toBe('granted');
    });

    it.each([
      ["one of the server's own users", callerOf({ iss: IDP, sub: 'ada' }), 'ada'],
      [
        'a user of another issuer',
        callerOf({ iss: PARTNER, sub: 'ada' }, undefined, { principalIssuer: PARTNER }),
        qualifiedSubject('ada', { issuer: PARTNER }),
      ],
    ])('names %s as a rule does in their own request', async (_label, caller, name) => {
      const builder = new AuthoritiesContextBuilder();
      const [scope, record] = [scopeWith(builder), recordOf(caller, builder)];
      const session = { scope, subscriber: record.subscriber, arguments: {}, authInfo: sessionCallerOf(caller) };

      for (const sub of ['ada', qualifiedSubject('ada', { issuer: PARTNER })]) {
        const event = eventWith({ attributes: { match: { 'user.sub': sub } } });
        const outcome = sub === name ? 'granted' : 'refused';
        expect((await reauthorizeOwner({ scope, record, event })).outcome).toBe(outcome);
        expect((await reauthorizeSubscriber({ ...session, event })).outcome).toBe(outcome);
      }
    });

    it('has the roles and claims stored with the subscription', async () => {
      const builder = new AuthoritiesContextBuilder({ claimsMapping: { roles: 'groups' } });
      const record = recordOf(callerOf({ iss: IDP, sub: 'ada', groups: ['editors'] }), builder);
      const event = eventWith({ roles: { any: ['editors'] } });
      const demoted = { ...record, subscriber: { ...record.subscriber, roles: [] } };

      expect((await reauthorizeOwner({ scope: scopeWith(builder), record, event })).outcome).toBe('granted');
      expect((await reauthorizeOwner({ scope: scopeWith(builder), record: demoted, event })).outcome).toBe('refused');
    });

    it('fails when a claimsResolver cannot read a caller without a token', async () => {
      const failure = new Error('no token to introspect');
      const builder = new AuthoritiesContextBuilder({
        claimsResolver: ({ token, user }) => {
          if (!token) throw failure;
          return { roles: [], permissions: [], claims: { ...user } };
        },
      });
      const record = recordOf(ada, builder);

      const check = await reauthorizeOwner({ scope: scopeWith(builder), record, event: forKind('person') });

      expect(check).toEqual({ outcome: 'failed', error: failure });
    });
  });
});

describe('the tenant of a stored owner', () => {
  const auth = { options: { mode: 'transparent', provider: IDP, issuerTenants: { [PARTNER]: ['acme'] } }, issuer: IDP };
  const partnerIn = (tenant: string) =>
    callerOf({ iss: PARTNER, sub: 'ada', org: tenant }, undefined, { principalIssuer: PARTNER, tenant });

  it.each([
    ['one listed for the issuer that named them', partnerIn('acme'), true],
    ['one that is not listed for it', partnerIn('globex'), false],
    ["any, for the server's own user", callerOf({ iss: IDP, sub: 'ada' }, undefined, { tenant: 'globex' }), true],
  ])('is kept when it is %s', async (_label, caller, kept) => {
    const { owner, ...earlier } = recordOf(caller);
    const { tenantId: _tenantId, ...subscriber } = earlier.subscriber;

    expect(await mayKeepOwner({ auth }, { ...earlier, owner })).toBe(kept);
    // Also as the owner alone, and the owner key of one stored without it, name it
    expect(await mayKeepOwner({ auth }, { ...earlier, subscriber, owner })).toBe(kept);
    expect(await mayKeepOwner({ auth }, { ...earlier, subscriber })).toBe(kept);
  });
});

describe('the subscription of a client that acts for itself', () => {
  const claims = { iss: IDP, sub: 'client:robot', client_id: 'robot', gty: 'client_credentials' };
  const auth = { options: { mode: 'local' }, issuer: IDP };
  const byClientId = new AuthoritiesContextBuilder({ claimsMapping: { userId: 'client_id' } });
  const byResolver = new AuthoritiesContextBuilder({
    claimsResolver: () => ({ roles: [], permissions: [], claims: { sub: 'robot' } }),
  });

  it.each([
    ['the subject of its token', undefined],
    ['a claim claimsMapping names', byClientId],
    ['a claimsResolver', byResolver],
  ])(
    'is kept when it names the client, and has ended without, with the user of rules from %s',
    async (_label, builder) => {
      const record = recordOf(callerOf(claims), builder);
      const { client, ...subscriber } = record.subscriber;
      const { owner: _owner, ...withoutOwner } = record;

      expect(client).toMatchObject({ clientId: 'robot' });
      expect(await mayKeepOwner({ auth }, record)).toBe(true);
      expect(await mayKeepOwner({ auth }, { ...record, subscriber })).toBe(false);
      expect(await mayKeepOwner({ auth }, { ...withoutOwner, subscriber })).toBe(false);
    },
  );

  it('is a matter of the server that issued the token only', async () => {
    const { client: _client, ...subscriber } = recordOf(callerOf(claims)).subscriber;
    const transparent = { options: { mode: 'transparent', provider: IDP }, issuer: IDP };
    const record = { ...recordOf(callerOf(claims)), subscriber };

    expect(await mayKeepOwner({ auth: transparent }, record)).toBe(true);
    expect(await mayKeepOwner({ auth }, recordOf(callerOf({ iss: IDP, sub: 'ada' })))).toBe(true);
  });
});

describe('the check of an open stream before it sends more', () => {
  const claims = { iss: IDP, sub: 'ada', id_jag: { iss: PARTNER, entry: 'entry-1' } };
  const checkOf = (caller: Partial<AuthInfo>, auth: Record<string, unknown>) =>
    streamOwnerCheck({ auth } as unknown as ScopeEntry, recordOf(caller).subscriber, caller);

  it('refuses a person an ID-JAG named once the entry of their token is not as it was', async () => {
    const issuedTokenState = jest.fn().mockResolvedValueOnce('live').mockResolvedValueOnce('ended');
    const check = checkOf(callerOf(claims), { issuedTokenState });

    expect(await check?.()).toEqual({ outcome: 'granted' });
    expect(await check?.()).toEqual({ outcome: 'refused', reason: 'entry_disabled' });
    expect(issuedTokenState).toHaveBeenCalledWith(expect.objectContaining(claims));
  });

  it('refuses nobody while the host cannot say, and tells that the next check may take as long', async () => {
    const issuedTokenState = jest
      .fn()
      .mockResolvedValueOnce('unchecked')
      .mockRejectedValueOnce(new Error('database down'))
      .mockResolvedValue('live');
    const check = checkOf(callerOf(claims), { issuedTokenState });

    const failed = { outcome: 'failed', error: expect.stringContaining('could not be checked'), isSlow: true };
    expect(await check?.()).toEqual(failed);
    expect(await check?.()).toEqual(failed);
    expect(await check?.()).toEqual({ outcome: 'granted' });
  });

  it('asks nothing for a person who signed in here', () => {
    const issuedTokenState = jest.fn();
    expect(checkOf(callerOf({ iss: IDP, sub: 'ada' }), { issuedTokenState })).toBeUndefined();
  });
});

describe('the subscription of a person an ID-JAG named', () => {
  const claims = { iss: IDP, sub: 'ada', id_jag: { iss: PARTNER, entry: 'entry-1' } };

  it('is kept only while the server says that their provider still has an entry', async () => {
    const record = recordOf(callerOf(claims));
    for (const hasEntry of [true, false]) {
      const checkAssertedOwner = jest.fn(async () => ({ mayStay: hasEntry }));
      expect(await mayKeepOwner({ auth: { checkAssertedOwner } }, record)).toBe(hasEntry);
      expect(checkAssertedOwner).toHaveBeenCalledWith(
        expect.objectContaining({ idJagEntry: { issuer: PARTNER, entry: 'entry-1' } }),
      );
    }
  });

  it('is neither kept nor ended while the server cannot say', async () => {
    const checkAssertedOwner = () => Promise.reject(new Error('database down'));
    await expect(mayKeepOwner({ auth: { checkAssertedOwner } }, recordOf(callerOf(claims)))).rejects.toThrow(
      'database down',
    );
  });

  it('keeps a tenant that the entry answered for their provider lists', async () => {
    const options = { mode: 'local', tenant: 'org' };
    const listed = { ...options, issuerTenants: { [PARTNER]: ['acme'] } };
    const entry = { profile: 'id-jag', issuer: PARTNER, tenant: 'acme' };
    const checkAssertedOwner = async () => ({ mayStay: true, entry });
    const tenantOptionsWith = (checked?: object) => (checked === entry ? listed : options);
    const auth = { options, issuer: IDP, checkAssertedOwner, tenantOptionsWith } as never;
    for (const [tenant, kept] of [
      ['acme', true],
      ['globex', false],
    ] as const) {
      const caller = callerOf({ ...claims, org: tenant }, undefined, { principalIssuer: PARTNER, tenant });
      expect(await mayKeepOwner({ auth }, recordOf(caller))).toBe(kept);
    }
  });
});
