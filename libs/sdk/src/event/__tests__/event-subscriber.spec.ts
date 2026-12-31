import { AuthoritiesContextBuilder } from '@frontmcp/auth';

import { eventSubscriberOf } from '../event-subscriber';

const signedIn = {
  user: { sub: 'ada', iss: 'https://auth.example.com', roles: ['admin'], permissions: ['orders:read'] },
  scopes: ['orders'],
};

describe('eventSubscriberOf', () => {
  it('names a signed-in caller by issuer and subject, with what the token says about them', () => {
    expect(eventSubscriberOf(signedIn)).toEqual({
      principalKey: 'principal:https://auth.example.com#ada',
      subscriber: {
        sub: 'ada',
        iss: 'https://auth.example.com',
        roles: ['admin'],
        permissions: ['orders:read'],
        scopes: ['orders'],
        claims: signedIn.user,
      },
    });
  });

  it('keeps the issuer that named a user, when it is not the own one of the server', () => {
    const authInfo = { ...signedIn, extra: { principalIssuer: 'https://partner.example.com' } };

    const identity = eventSubscriberOf(authInfo, new AuthoritiesContextBuilder());

    expect(identity?.subscriber).toMatchObject({ sub: 'ada', principalIssuer: 'https://partner.example.com' });
  });

  it('names a caller whose token has no issuer by subject alone', () => {
    const identity = eventSubscriberOf({ user: { sub: 'bob' } } as never);

    expect(identity?.principalKey).toBe('principal:bob');
    expect(identity?.subscriber).toEqual({
      sub: 'bob',
      roles: [],
      permissions: [],
      scopes: [],
      claims: { sub: 'bob' },
    });
  });

  it('names a client that subscribed for itself', () => {
    const robot = { sub: 'client:robot', iss: 'https://auth.example.com', scope: 'orders', gty: 'client_credentials' };

    expect(eventSubscriberOf({ user: robot } as never)?.subscriber.client).toEqual({
      clientId: 'robot',
      scopes: ['orders'],
    });
  });

  it.each([
    ['no auth', {}],
    ['an anonymous subject', { user: { sub: 'anon:6f1c' } }],
    ['an empty subject', { user: { sub: '' } }],
  ])('gives %s no identity', (_label, authInfo) => {
    expect(eventSubscriberOf(authInfo as never)).toBeUndefined();
  });

  it('resolves roles and the tenant through the claims mapping of the authorities', () => {
    const contextBuilder = new AuthoritiesContextBuilder({
      claimsMapping: { roles: 'realm.roles', tenantId: 'org_id' },
    });
    const authInfo = {
      user: { sub: 'ada', iss: 'https://auth.example.com', realm: { roles: ['editor'] }, org_id: 'acme' },
    };

    const identity = eventSubscriberOf(authInfo, contextBuilder);

    expect(identity?.principalKey).toBe('principal:https://auth.example.com#ada');
    expect(identity?.subscriber.roles).toEqual(['editor']);
    expect(identity?.subscriber.tenantId).toBe('acme');
    expect(identity?.subscriber.sub).toBe('ada');
  });

  it('leaves the tenant out when the claims mapping names none', () => {
    const identity = eventSubscriberOf(signedIn, new AuthoritiesContextBuilder({}));

    expect(identity?.subscriber).not.toHaveProperty('tenantId');
  });

  it('names the tenant of `auth.tenant`, with or without authorities, and none for a caller without one', () => {
    const inTenant = { ...signedIn, extra: { tenant: 'acme' } };

    for (const contextBuilder of [undefined, new AuthoritiesContextBuilder()]) {
      expect(eventSubscriberOf(inTenant, contextBuilder)?.subscriber.tenantId).toBe('acme');
      expect(eventSubscriberOf(signedIn, contextBuilder)?.subscriber).not.toHaveProperty('tenantId');
    }
  });

  it("stores the entry a person's ID-JAG was redeemed under, also when a claimsResolver answers other claims", () => {
    const issuer = 'https://acme.idp.example';
    const authInfo = { user: { ...signedIn.user, id_jag: { iss: issuer, entry: 'entry-1' } } };
    const resolving = new AuthoritiesContextBuilder({ claimsResolver: () => ({ claims: { team: 'crm' } }) as never });

    for (const contextBuilder of [undefined, resolving]) {
      expect(eventSubscriberOf(authInfo, contextBuilder)?.subscriber.idJagEntry).toEqual({ issuer, entry: 'entry-1' });
    }
    expect(eventSubscriberOf(authInfo, resolving)?.subscriber.claims).not.toHaveProperty('id_jag');
    expect(eventSubscriberOf(signedIn)?.subscriber).not.toHaveProperty('idJagEntry');
  });

  it("stores the entry id and provider issuer of a WAG principal's subscription", () => {
    const workload = { issuer: 'https://wip.acme.example', subject: 'agent-7', entry: 'acme-agents' };
    const authInfo = {
      clientId: 'wag:acme-agents:agent-7',
      user: { sub: 'wag:acme-agents:agent-7', iss: 'https://mcp.example.com' },
      extra: { principal: { kind: 'machine', sub: 'wag:acme-agents:agent-7', workload } },
    };

    expect(eventSubscriberOf(authInfo)?.subscriber.workload).toEqual({
      entry: 'acme-agents',
      issuer: 'https://wip.acme.example',
    });
  });

  it("gives a person's subscription no workload", () => {
    const authInfo = { ...signedIn, extra: { principal: { kind: 'person', sub: 'ada' } } };

    expect(eventSubscriberOf(authInfo)?.subscriber).not.toHaveProperty('workload');
  });
});
