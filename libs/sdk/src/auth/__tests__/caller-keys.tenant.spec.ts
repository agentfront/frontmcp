/**
 * With `auth.tenant`, the same issuer and subject under two tenants are two callers wherever a key names the caller:
 * persistent questions and event subscriptions (`principalKeyOf`), and MCP 2026-07-28 task owners.
 * Without a tenant every key stays as it was.
 */
import 'reflect-metadata';

import { questionSubjectOf } from '../../elicitation/questions/question-subject';
import { eventSubscriberOf } from '../../event/event-subscriber';
import { resolveTaskPrincipal } from '../../transport/mcp-20260728/dispatcher';

const ISSUER = 'https://idp.example';

/** The auth info of `nour` signed in at `tenant`, or without one. */
function nourAt(tenant?: string): Record<string, unknown> {
  return {
    clientId: 'nour',
    user: { iss: ISSUER, sub: 'nour' },
    extra: { user: { iss: ISSUER, sub: 'nour' }, ...(tenant !== undefined && { tenant }) },
  };
}

describe('caller keys with auth.tenant', () => {
  it('gives persistent questions of the same user in two tenants two subjects', () => {
    expect(questionSubjectOf(nourAt('acme') as never)).not.toBe(questionSubjectOf(nourAt('globex') as never));
    expect(questionSubjectOf(nourAt('acme') as never)).toBe(questionSubjectOf(nourAt('acme') as never));
  });

  it('gives event subscriptions of the same user in two tenants two owners', () => {
    const acme = eventSubscriberOf(nourAt('acme') as never)?.principalKey;
    expect(acme).toEqual(expect.any(String));
    expect(acme).not.toBe(eventSubscriberOf(nourAt('globex') as never)?.principalKey);
  });

  it('gives MCP 2026-07-28 tasks of the same user in two tenants two owners', () => {
    expect(resolveTaskPrincipal(nourAt('acme'))).not.toBe(resolveTaskPrincipal(nourAt('globex')));
  });

  it('keeps every key of a caller without a tenant as it was', () => {
    expect(questionSubjectOf(nourAt() as never)).toBe(`principal:${ISSUER}#nour`);
    expect(eventSubscriberOf(nourAt() as never)?.principalKey).toBe(`principal:${ISSUER}#nour`);
    expect(resolveTaskPrincipal(nourAt())).toBe(resolveTaskPrincipal({ clientId: 'nour', user: { iss: ISSUER } }));
  });
});
