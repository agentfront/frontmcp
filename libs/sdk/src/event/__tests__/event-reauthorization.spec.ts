import {
  AuthoritiesContextBuilder,
  AuthoritiesEngine,
  AuthoritiesEvaluatorRegistry,
  AuthoritiesProfileRegistry,
  type AuthPrincipal,
} from '@frontmcp/auth';
import { type AuthInfo } from '@frontmcp/protocol';

import { type EventEntry, type ScopeEntry } from '../../common';
import {
  AuthorizationRequiredError,
  PublicMcpError,
  RemoteAuthError,
  ToolCredentialsRequiredError,
} from '../../errors';
import { sessionCallerOf } from '../../notification/notification.service';
import { ownerIdentityOf } from '../event-owner';
import { reauthorizeOwner, reauthorizeSubscriber } from '../event-reauthorization';
import { eventSubscriberOf } from '../event-subscriber';

const IDP = 'https://idp.example.com';

/** The auth info of a caller's own request. */
function callerOf(user: Record<string, unknown>, principal?: AuthPrincipal): Partial<AuthInfo> {
  return {
    token: 'a-bearer-token',
    clientId: String(user['sub']),
    scopes: [],
    user,
    extra: { user, ...(principal && { principal }) },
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
    const errors: Array<[string, Error]> = [
      ['a remote server', new RemoteAuthError('crm', 'the caller has no token to forward')],
      ['an app to authorize', new AuthorizationRequiredError({ appId: 'crm', toolId: 'crm:access' })],
      ['a provider to connect', new ToolCredentialsRequiredError({ toolId: 'crm_access', providers: ['crm'] })],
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

    it('takes any other public error as a refusal', async () => {
      const error = new PublicMcpError('the account is closed');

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
