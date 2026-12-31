import {
  AuthoritiesContextBuilder,
  detectPrincipal,
  grantSubjectOf,
  JWT_BEARER_GRANT_TYPE,
  tenantOf,
  WAG_GRANT_PROFILE,
  type GrantSubject,
} from '@frontmcp/auth';
import { type AuthInfo } from '@frontmcp/protocol';

import { appGrantOf } from '../../auth/authorized-apps.utils';
import { principalScopeIdentity } from '../../auth/session-scope-identity';
import { type EventSubscriber } from '../../common';
import { resolveIssuer } from '../../common/utils/issuer-subject.utils';
import { principalKeyOf } from '../../elicitation/questions/question-subject';
import { ownerAuthInfoOf, ownerIdentityOf, type OwnedSubscription } from '../event-owner';
import { eventSubscriberOf } from '../event-subscriber';

const IDP = 'https://idp.example.com';
const PARTNER = 'https://partner.example.com';
const DESK = 'https://desk.example.com';

const localServer = { auth: { options: { mode: 'local' }, issuer: 'https://mcp.example.com' } };
/** A server that also signs users in through a provider, which names them itself. */
const serverWithProvider = {
  auth: {
    ...localServer.auth,
    acceptsGrantSubject: (subject: GrantSubject) =>
      grantSubjectOf(subject, { mode: 'local', hasProviders: true }) !== 'sign_in_again',
  },
};
const staticServer = { auth: { options: { mode: 'static', tokens: ['a-static-key'] }, issuer: 'static' } };
const transparentServer = { auth: { options: { mode: 'transparent', provider: IDP }, issuer: IDP } };
/** A server that takes tokens of any issuer, and those that name none. */
const anyIssuerServer = {
  auth: { options: { mode: 'transparent', provider: IDP, providerConfig: { verifyIssuer: false } }, issuer: IDP },
};
/** One of the scopes of a server whose apps sign users in in several ways. */
const deskScope = { ...localServer, signInIssuer: DESK };

interface CallerParts {
  scopes?: string[];
  principalIssuer?: string;
  signInIssuer?: string;
  userId?: string;
  tenant?: string;
  principal?: unknown;
}

/** The auth info of a request without a session, as session verification makes it from a token's claims. */
function callerOf(user: Record<string, unknown>, parts: CallerParts = {}): Partial<AuthInfo> {
  const { scopes = [], principal = detectPrincipal(user), ...named } = parts;
  const extra = { user, sessionId: undefined, principalIssuer: undefined, principal, ...named };
  return {
    token: 'a-bearer-token',
    clientId: String(user['sub']),
    scopes,
    user,
    extra,
  } as unknown as Partial<AuthInfo>;
}

/** What `events/subscribe` stores of a caller, as a store gives it back. */
function storedOwnerOf(authInfo: Partial<AuthInfo>, builder?: AuthoritiesContextBuilder): OwnedSubscription {
  const identity = eventSubscriberOf(authInfo, builder);
  if (!identity) throw new Error('the caller cannot own a subscription');
  const { principalKey, subscriber } = identity;
  return JSON.parse(JSON.stringify({ principalKey, subscriber, owner: ownerIdentityOf(authInfo, subscriber) }));
}

/** A subscription stored before records had `owner`. */
function storedWithout(record: OwnedSubscription): OwnedSubscription {
  const { owner: _owner, ...earlier } = record;
  return earlier;
}

/** How a server tells a caller from every other one. */
function namesOf(authInfo: Partial<AuthInfo> | undefined) {
  return {
    storage: principalScopeIdentity(authInfo),
    key: principalKeyOf(authInfo),
    issuer: resolveIssuer(authInfo),
    tenant: tenantOf(authInfo),
    principal: authInfo?.extra?.['principal'] ?? detectPrincipal({ ...authInfo?.user }),
  };
}

const workloadClaims = {
  iss: 'https://mcp.example.com',
  sub: 'wag:acme-agents:team:agent-7',
  gty: WAG_GRANT_PROFILE,
  wag: { iss: 'https://wip.acme.example', sub: 'team:agent-7', entry: 'acme-agents' },
};

const callers = [
  ['a user of the server', localServer, callerOf({ iss: 'https://mcp.example.com', sub: 'ada' })],
  ['a user whose token names no issuer', localServer, callerOf({ sub: 'ada', team: 'ops' })],
  ['a user whose subject holds a #', localServer, callerOf({ iss: 'https://mcp.example.com', sub: 'crm#ada' })],
  ['a user without an issuer whose subject holds a #', localServer, callerOf({ sub: 'crm#ada' })],
  [
    'a user another issuer named',
    localServer,
    callerOf({ iss: 'https://mcp.example.com', sub: 'ada' }, { principalIssuer: PARTNER }),
  ],
  ['a user of the provider', transparentServer, callerOf({ iss: IDP, sub: 'ada' })],
  ['a user of the provider, with a trailing slash', transparentServer, callerOf({ iss: `${IDP}/`, sub: 'ada' })],
  [
    'a user of an additional issuer',
    transparentServer,
    callerOf({ iss: `${PARTNER}/`, sub: 'ada' }, { principalIssuer: PARTNER }),
  ],
  [
    'a user of a tenant',
    transparentServer,
    callerOf({ iss: IDP, sub: 'ada', org: 'acme:north/1#2' }, { tenant: 'acme:north/1#2' }),
  ],
  [
    'a user of an additional issuer and a tenant',
    transparentServer,
    callerOf({ iss: PARTNER, sub: 'ada', org: 'acme' }, { principalIssuer: PARTNER, tenant: 'acme' }),
  ],
  [
    'a user whose token names no issuer, where another one may have named them',
    anyIssuerServer,
    callerOf({ sub: 'ada' }, { principalIssuer: '' }),
  ],
  [
    'a user of one of several sign-ins',
    deskScope,
    callerOf({ iss: 'https://mcp.example.com', sub: 'ada' }, { signInIssuer: DESK }),
  ],
  ['a user an in-process client names', deskScope, callerOf({ iss: 'direct', sub: 'ada' }, { signInIssuer: DESK })],
  ['a machine', transparentServer, callerOf({ iss: IDP, sub: 'billing', client_id: 'billing' })],
  [
    'the holder of a static key',
    staticServer,
    callerOf({ iss: 'static', sub: 'static:0a1b' }, { principal: { kind: 'machine', sub: 'static:0a1b' } }),
  ],
  [
    'a workload',
    localServer,
    callerOf(workloadClaims, { principal: detectPrincipal(workloadClaims, { issuedHere: true }) }),
  ],
  [
    'a workload of a server with a provider',
    serverWithProvider,
    callerOf(workloadClaims, { principal: detectPrincipal(workloadClaims, { issuedHere: true }) }),
  ],
  [
    'a user an identity assertion names, on a server with a provider',
    serverWithProvider,
    callerOf({ iss: 'https://mcp.example.com', sub: 'ada', client_id: 'crm', gty: JWT_BEARER_GRANT_TYPE }),
  ],
] as const;

describe('the owner of a stored subscription', () => {
  describe.each(callers)('%s', (_label, server, caller) => {
    it('is named as in their own requests', () => {
      expect(namesOf(ownerAuthInfoOf(server, storedOwnerOf(caller)))).toEqual(namesOf(caller));
    });

    it('is named so by a subscription stored without `owner` too', () => {
      const earlier = storedWithout(storedOwnerOf(caller));

      expect(namesOf(ownerAuthInfoOf(server, earlier))).toEqual(namesOf(caller));
    });
  });

  it('has the claims, the subject and the scopes, and neither a token nor a session', () => {
    const user = { iss: PARTNER, sub: 'ada', team: 'ops', org: 'acme' };
    const caller = callerOf(user, { scopes: ['read'], principalIssuer: PARTNER, tenant: 'acme' });

    expect(ownerAuthInfoOf(transparentServer, storedOwnerOf(caller))).toEqual({
      clientId: 'ada',
      scopes: ['read'],
      user,
      extra: { user, principalIssuer: PARTNER, tenant: 'acme' },
    });
  });

  it('keeps the subject of the token beside the user id claimsMapping resolves', () => {
    const builder = new AuthoritiesContextBuilder({ claimsMapping: { userId: 'employee' } });
    const caller = callerOf({ iss: IDP, sub: 'ada', employee: 'E-17' });
    const record = storedOwnerOf(caller, builder);

    expect(record.subscriber.sub).toBe('E-17');
    for (const stored of [record, storedWithout(record)]) {
      const authInfo = ownerAuthInfoOf(transparentServer, stored);
      expect(namesOf(authInfo)).toEqual(namesOf(caller));
      expect(builder.build(authInfo as never).user).toEqual(builder.build(caller as never).user);
    }
  });

  it('keeps the claims of the token when a claimsResolver decides those of the subscriber', () => {
    const builder = new AuthoritiesContextBuilder({
      claimsResolver: ({ user }) => ({
        roles: (user as { groups?: string[] }).groups ?? [],
        permissions: [],
        claims: { team: 'ops' },
      }),
    });
    const caller = callerOf({ iss: IDP, sub: 'ada', groups: ['editors'] });
    const record = storedOwnerOf(caller, builder);

    expect(record.subscriber.claims).toEqual({ team: 'ops' });
    const authInfo = ownerAuthInfoOf(transparentServer, record);
    expect(namesOf(authInfo)).toEqual(namesOf(caller));
    expect(builder.build(authInfo as never).user).toEqual(builder.build(caller as never).user);
    expect(namesOf(ownerAuthInfoOf(transparentServer, storedWithout(record)))).toEqual(namesOf(caller));
  });

  it.each([
    ['adds a claim', { client_id: 'crm', groups: ['editors'] }],
    ['changes a claim', { team: 'sales' }],
    ['names another subject', { sub: 'E-17' }],
  ])('keeps the claims of the token when a claimsResolver %s', (_label, decided) => {
    const builder = new AuthoritiesContextBuilder({
      claimsResolver: ({ user }) => ({ roles: [], permissions: [], claims: { ...user, ...decided } }),
    });
    const user = { iss: IDP, sub: 'ada', team: 'ops' };
    const caller = callerOf(user);
    const record = storedOwnerOf(caller, builder);

    expect(record.subscriber.claims).toEqual({ ...user, ...decided });
    const authInfo = ownerAuthInfoOf(transparentServer, record);
    expect(authInfo?.user).toEqual(user);
    expect(namesOf(authInfo)).toEqual(namesOf(caller));
  });

  it('is named without a token that names no issuer, beside the issuer that qualifies them', () => {
    const caller = callerOf({ sub: 'ada' }, { principalIssuer: PARTNER });

    expect(namesOf(ownerAuthInfoOf(localServer, storedOwnerOf(caller)))).toEqual(namesOf(caller));
  });

  it('is who a host named in process, by the issuer of its user and by the user beside it', () => {
    const service = { iss: PARTNER, sub: 'service' };
    for (const parts of [{ signInIssuer: PARTNER }, { userId: 'ada' }, { signInIssuer: PARTNER, userId: 'ada' }]) {
      const caller = callerOf(service, parts);

      expect(namesOf(ownerAuthInfoOf(localServer, storedOwnerOf(caller)))).toEqual(namesOf(caller));
    }
  });

  it('stores the claims once when the subscriber has the same', () => {
    const { owner } = storedOwnerOf(callerOf({ iss: IDP, sub: 'ada', groups: ['editors'] }));

    expect(owner).toEqual({ sub: 'ada' });
  });

  it.each([
    ['a machine the server decided on', detectPrincipal({ sub: 'robot-7', client_id: 'robot-7' })],
    ['a person', detectPrincipal({ sub: 'robot-7', client_id: 'robot-7' }, { issuedHere: true })],
  ])('stays %s, when the subject of a token of this server is its client', (_label, principal) => {
    const caller = callerOf({ iss: 'https://mcp.example.com', sub: 'robot-7', client_id: 'robot-7' }, { principal });
    const { subscriber, principalKey } = storedOwnerOf(caller);
    const record = { subscriber, principalKey, owner: ownerIdentityOf(caller, subscriber, localServer) };

    expect(ownerAuthInfoOf(localServer, record)?.extra?.['principal']).toEqual(principal);
  });

  it('keeps the principal the server decided, when the claims name another', () => {
    const claims = { iss: IDP, sub: 'robot-7' };
    const decided = { ...detectPrincipal(claims), kind: 'machine' as const };

    const record = storedOwnerOf(callerOf(claims, { principal: decided }));

    expect(record.owner).toEqual({ sub: 'robot-7', principal: decided });
    expect(ownerAuthInfoOf(transparentServer, record)?.extra?.['principal']).toEqual(decided);
  });

  it.each([
    ['the claims', { authorized_apps: ['shop'] }, undefined],
    ['the authorization of the host', {}, { authorizedAppIds: ['shop'] }],
    ['the claims and the authorization of the host', { authorized_apps: ['shop'] }, { authorizedApps: { desk: {} } }],
  ])('was granted the same apps, named by %s', (_label, claims, authorization) => {
    const caller = callerOf({ iss: IDP, sub: 'ada', ...claims });
    const withAuthorization = { ...caller, extra: { ...caller.extra, ...(authorization && { authorization }) } };

    const authInfo = ownerAuthInfoOf(transparentServer, storedOwnerOf(withAuthorization));

    expect(appGrantOf(undefined, authInfo)).toEqual(appGrantOf(undefined, withAuthorization));
  });

  it('has the issuer a subscription keeps without the subject, which the owner key says', () => {
    const { owner: _owner, ...caller } = storedOwnerOf(callerOf({ iss: PARTNER, sub: 'ada' }));

    const own = ownerAuthInfoOf(transparentServer, { ...caller, owner: {} });
    const partners = ownerAuthInfoOf(transparentServer, { ...caller, owner: { principalIssuer: PARTNER } });

    expect([own?.clientId, partners?.clientId]).toEqual(['ada', 'ada']);
    expect(own?.extra).not.toHaveProperty('principalIssuer');
    expect(partners?.extra).toMatchObject({ principalIssuer: PARTNER });
  });

  describe('of a subscription stored without `owner`, by its owner key', () => {
    const subscriber = (iss?: string, claims: Record<string, unknown> = {}): EventSubscriber => ({
      sub: 'E-17',
      ...(iss && { iss }),
      roles: [],
      permissions: [],
      scopes: [],
      claims,
    });

    it.each([
      ['the issuer of the token', `principal:${IDP}#a#b`, subscriber(IDP), 'a#b', undefined],
      ['the subject of the token', 'principal:a#b', subscriber(undefined, { sub: 'a#b' }), 'a#b', undefined],
      ['another issuer', `principal:${PARTNER}#a#b`, subscriber(IDP, { sub: 'a#b' }), 'a#b', PARTNER],
      ['another issuer, without a `sub` claim', `principal:${PARTNER}#a#b`, subscriber(IDP), 'a#b', PARTNER],
      [
        'another issuer, beside a mapped `sub`',
        `principal:${PARTNER}#ada`,
        subscriber(IDP, { sub: 'E' }),
        'ada',
        PARTNER,
      ],
      ['a subject alone', 'principal:ada', subscriber(IDP), 'ada', undefined],
    ])('reads %s', (_label, principalKey, owner, sub, principalIssuer) => {
      const authInfo = ownerAuthInfoOf(localServer, { principalKey, subscriber: owner });

      expect(authInfo?.user?.sub).toBe(sub);
      expect(authInfo?.clientId).toBe(sub);
      expect(authInfo?.extra?.['principalIssuer']).toBe(principalIssuer);
    });

    it('asks who named the user, by the claims, only for a key that names no other issuer', () => {
      const acceptsGrantSubject = jest.fn(() => false);
      const server = { auth: { ...localServer.auth, acceptsGrantSubject } };
      const named = (principalKey: string) => ownerAuthInfoOf(server, { principalKey, subscriber: subscriber(IDP) });

      expect(named(`principal:${PARTNER}#ada`)?.extra?.['principalIssuer']).toBe(PARTNER);
      expect(acceptsGrantSubject).not.toHaveBeenCalled();
      expect(named(`principal:${IDP}#ada`)).toBeUndefined();
      expect(acceptsGrantSubject).toHaveBeenCalledWith({ subjectIssuer: undefined, subjectOrigin: undefined });
    });

    it.each([true, false])('asks whose user an ID-JAG named, when the token does not say it (%s)', (isSaid) => {
      const claims = { gty: JWT_BEARER_GRANT_TYPE };
      const saysWhoseUser = jest.fn(() => isSaid);
      const server = { auth: { ...serverWithProvider.auth, saysWhoseUser } };
      const record = { principalKey: `principal:${IDP}#ada`, subscriber: subscriber(IDP, claims) };

      expect(ownerAuthInfoOf(server, record)?.clientId).toBe(isSaid ? 'ada' : undefined);
      expect(saysWhoseUser).toHaveBeenCalledWith({ ...claims, sub: 'ada' });
    });

    it('finds who named the user beside a `sub` claim that is a mapped one', () => {
      const owner = subscriber(IDP, { sub: 'E-17', sub_id: { format: 'opaque', id: 'ada' } });
      const authInfo = ownerAuthInfoOf(serverWithProvider, { principalKey: `principal:${IDP}#ada`, subscriber: owner });

      expect(authInfo?.clientId).toBe('ada');
    });

    it.each([
      ['may be a subject, or an issuer and a subject', 'principal:a#b', subscriber()],
      ['ends with a `sub` claim that may be a mapped one', 'principal:crm#ada', subscriber(undefined, { sub: 'ada' })],
      ['has a `#` in what would be its issuer', `principal:${PARTNER}#crm#ada`, subscriber(IDP, { sub: 'ada' })],
      ['is not the key of a principal', `session:${IDP}#ada`, subscriber(IDP)],
      ['has a tenant and no principal', 'tenant-principal:acme', subscriber(IDP)],
      ['has a tenant that cannot be decoded', `tenant-principal:%E0%A4%A:principal:${IDP}#ada`, subscriber(IDP)],
    ])('names nobody when the key %s', (_label, principalKey, owner) => {
      expect(ownerAuthInfoOf(localServer, { principalKey, subscriber: owner })).toBeUndefined();
    });
  });
});
