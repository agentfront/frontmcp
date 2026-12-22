import { type EventSubscriptionRef } from '../../common';
import { subscriptionForCheck } from '../event-subscription-info';

function subscription(claims: Record<string, unknown>): EventSubscriptionRef {
  return {
    id: 'sub_0001',
    name: 'ticket.updated',
    mode: 'webhook',
    subscriber: {
      sub: 'ada',
      iss: 'https://auth.example.com',
      tenantId: 'acme',
      roles: ['admin'],
      permissions: ['tickets:read'],
      scopes: ['tickets'],
      claims,
      workload: { entry: 'billing-agent', issuer: 'https://auth.example.com' },
    },
  };
}

describe('subscriptionForCheck()', () => {
  it('copies the subscription at every depth', () => {
    const original = subscription({ org: { teams: ['support'] } });

    const copy = subscriptionForCheck(original);

    expect(copy).toEqual(original);
    expect(copy.subscriber).not.toBe(original.subscriber);
    expect(copy.subscriber.roles).not.toBe(original.subscriber.roles);
    (copy.subscriber.claims['org'] as { teams: string[] }).teams.push('billing');
    expect(original.subscriber.claims).toEqual({ org: { teams: ['support'] } });
  });

  it('gives id, name, mode and subscriber, and nothing else its source holds', () => {
    const stored = { ...subscription({}), delivery: { url: 'https://hooks.example.com', secret: 'whsec_secret' } };

    expect(Object.keys(subscriptionForCheck(stored))).toEqual(['id', 'name', 'mode', 'subscriber']);
  });

  it('keeps the part of a claim that cannot be copied as it is, and copies all around it', () => {
    const refresh = () => undefined;
    const claimsNow = () => ({ refresh, org: { refresh, teams: [{ name: 'support', refresh }, { name: 'sales' }] } });
    const original = subscription(claimsNow());

    const { claims } = subscriptionForCheck(original).subscriber;

    expect(claims).toEqual(claimsNow());
    const { teams } = claims['org'] as { teams: Array<{ name: string }> };
    expect(Array.isArray(teams)).toBe(true);
    teams[0].name = 'changed-by-check';
    teams.push({ name: 'billing' });
    expect(original.subscriber.claims).toEqual(claimsNow());
  });

  it('copies a claim that contains itself, also around a part that cannot be copied', () => {
    const org: Record<string, unknown> = { plan: 'pro', refresh: () => undefined };
    org['self'] = org;

    const copy = subscriptionForCheck(subscription({ org })).subscriber.claims['org'] as Record<string, unknown>;

    expect(copy).not.toBe(org);
    expect(copy['self']).toBe(copy);
    expect(copy).toMatchObject({ plan: 'pro', refresh: org['refresh'] });
  });

  it('gives a subscriber whose claims resolver named no claims none', () => {
    const { claims } = subscriptionForCheck(subscription(undefined as never)).subscriber;

    expect(claims).toEqual({});
  });
});
