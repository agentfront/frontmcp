/** With `auth.tenant`, a user's approvals belong to the tenant they were granted in; without one nothing changes. */
import 'reflect-metadata';

import { resolveApprovalIdentity } from '../approval.identity';

const nourAt = (tenant?: string, verifiedSessionId?: string) => ({
  verifiedSessionId,
  authInfo: { clientId: 'nour', extra: { sub: 'nour', ...(tenant !== undefined && { tenant }) } },
});

describe('resolveApprovalIdentity with auth.tenant', () => {
  it('gives the same user in two tenants two user ids', () => {
    expect(resolveApprovalIdentity(nourAt('acme', 's1')).userId).not.toBe(
      resolveApprovalIdentity(nourAt('globex', 's2')).userId,
    );
  });

  it('gives the same user in two tenants two keys without a verified session', () => {
    expect(resolveApprovalIdentity(nourAt('acme')).sessionId).not.toBe(
      resolveApprovalIdentity(nourAt('globex')).sessionId,
    );
  });

  it('keeps the user id of a caller without a tenant as it was', () => {
    expect(resolveApprovalIdentity(nourAt(undefined, 's1'))).toEqual({ sessionId: 's1', userId: 'nour' });
  });
});
