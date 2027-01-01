/** What a configured `ipFilter` decides for a request with no client IP: a deny list refuses it, else `defaultAction` decides. */
import type { NamespacedStorage } from '@frontmcp/utils';

import { GuardManager } from '../guard.manager';
import type { GuardConfig } from '../types';

const unusedStorage = {} as NamespacedStorage;

function managerWith(ipFilter: GuardConfig['ipFilter']): GuardManager {
  return new GuardManager(unusedStorage, { enabled: true, ipFilter });
}

describe('GuardManager.checkIpFilter with no client IP (GHSA-hwfp-xv2f-fr8g)', () => {
  it.each([undefined, ''])('rejects a request with client IP %p when defaultAction is deny', (clientIp) => {
    const manager = managerWith({ allowList: ['10.0.0.0/8'], defaultAction: 'deny' });

    expect(manager.checkIpFilter(clientIp)).toEqual({ allowed: false, reason: 'default' });
  });

  it('allows a request with no client IP when defaultAction is allow and there is no deny list', () => {
    const manager = managerWith({ allowList: ['10.0.0.0/8'], denyList: [], defaultAction: 'allow' });

    expect(manager.checkIpFilter(undefined)).toEqual({ allowed: true, reason: 'default' });
  });

  it('treats a missing defaultAction as allow, the documented default', () => {
    const manager = managerWith({ allowList: ['10.0.0.0/8'] });

    expect(manager.checkIpFilter(undefined)).toEqual({ allowed: true, reason: 'default' });
  });

  it.each([undefined, '', 'not-an-ip'])('refuses client IP %p while there is a deny list', (clientIp) => {
    const refused = { allowed: false, reason: 'unknown-address' };

    expect(managerWith({ denyList: ['10.0.0.0/8'] }).checkIpFilter(clientIp)).toEqual(refused);
    expect(managerWith({ denyList: ['10.0.0.0/8'], defaultAction: 'allow' }).checkIpFilter(clientIp)).toEqual(refused);
  });

  it('applies the rules to an IPv6 address with a zone id', () => {
    const manager = managerWith({ denyList: ['fe80::/10'] });

    expect(manager.checkIpFilter('fe80::1%en0')).toMatchObject({ allowed: false, reason: 'denylisted' });
    expect(manager.checkIpFilter('2001:db8::1%en0')).toEqual({ allowed: true, reason: 'default' });
  });

  it('decides for a peer on a Unix socket, which has no address, by defaultAction', () => {
    const peer = { unixSocket: true };

    expect(managerWith({ denyList: ['0.0.0.0/0'] }).checkIpFilter(undefined, peer)).toEqual({
      allowed: true,
      reason: 'default',
    });
    expect(managerWith({ denyList: ['0.0.0.0/0'], defaultAction: 'deny' }).checkIpFilter(undefined, peer)).toEqual({
      allowed: false,
      reason: 'default',
    });
  });

  it('applies the rules to the address a proxy on the Unix socket names', () => {
    const manager = managerWith({ denyList: ['10.0.0.0/8'] });

    expect(manager.checkIpFilter('10.0.0.7', { unixSocket: true })).toMatchObject({ allowed: false });
    expect(manager.checkIpFilter('not-an-ip', { unixSocket: true })).toEqual({
      allowed: false,
      reason: 'unknown-address',
    });
  });

  it('decides the same way for no IP and for an IP it cannot parse', () => {
    const manager = managerWith({ allowList: ['10.0.0.0/8'], defaultAction: 'deny' });

    expect(manager.checkIpFilter(undefined)).toEqual(manager.checkIpFilter('not-an-ip'));
  });

  it('still makes no decision when no ipFilter is configured', () => {
    const manager = new GuardManager(unusedStorage, { enabled: true });

    expect(manager.checkIpFilter(undefined)).toBeUndefined();
  });

  it('never allow-lists a request with no client IP', () => {
    const manager = managerWith({ allowList: ['0.0.0.0/0'], defaultAction: 'deny' });

    expect(manager.isIpAllowListed(undefined)).toBe(false);
  });
});
