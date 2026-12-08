/**
 * `fetch.egress` (#1645, BC2-028): by default `this.fetch()` refuses loopback, private, link-local and cloud metadata
 * destinations. `allowPrivate` opens loopback and private ranges, never link-local or metadata; an `allow` entry opens
 * what it names, and a `deny` entry wins over both.
 */
import { EgressPolicy } from '../egress-policy';

const PUBLIC = [{ address: '203.0.113.7' }];

describe('EgressPolicy', () => {
  describe('by default', () => {
    const policy = new EgressPolicy();

    it.each([
      '127.0.0.1',
      '10.0.0.8',
      '172.16.4.2',
      '192.168.1.1',
      '100.64.0.1',
      '[::1]',
      '[fd00::1]',
      '[::ffff:127.0.0.1]',
    ])('refuses the IP literal %s', (host) => {
      expect(policy.hostVerdict(host)).toMatchObject({
        kind: 'refused',
        reason: expect.stringContaining('fetch.egress.allowPrivate'),
      });
    });

    it.each(['169.254.169.254', '[fd00:ec2::254]', '100.100.100.200'])('refuses the metadata address %s', (host) => {
      expect(policy.hostVerdict(host)).toMatchObject({
        kind: 'refused',
        reason: expect.stringContaining('only a fetch.egress.allow entry reaches it'),
      });
    });

    it('refuses loopback and metadata names before any lookup', () => {
      expect(policy.hostVerdict('localhost')).toMatchObject({ kind: 'refused' });
      expect(policy.hostVerdict('api.localhost')).toMatchObject({ kind: 'refused' });
      expect(policy.hostVerdict('metadata.google.internal.')).toMatchObject({ kind: 'refused' });
    });

    it('allows a public IP literal, and resolves a name first', () => {
      expect(policy.hostVerdict('203.0.113.7')).toEqual({ kind: 'allowed' });
      expect(policy.hostVerdict('api.example.com')).toEqual({ kind: 'resolve' });
    });

    it('refuses a name whose DNS answer holds a private address, naming it', () => {
      expect(policy.addressesRefusal('db.example.com', [{ address: '203.0.113.7' }, { address: '10.1.2.3' }])).toBe(
        'db.example.com resolves to 10.1.2.3, a private address; set fetch.egress.allowPrivate or list it in fetch.egress.allow',
      );
      expect(policy.addressesRefusal('api.example.com', PUBLIC)).toBeUndefined();
    });
  });

  describe('with allowPrivate', () => {
    const policy = new EgressPolicy({ allowPrivate: true });

    it('allows loopback and private addresses and names', () => {
      expect(policy.hostVerdict('127.0.0.1')).toEqual({ kind: 'allowed' });
      expect(policy.hostVerdict('localhost')).toEqual({ kind: 'allowed' });
      expect(policy.addressesRefusal('db.internal', [{ address: '10.1.2.3' }, { address: '::1' }])).toBeUndefined();
    });

    it('still refuses link-local and metadata addresses', () => {
      expect(policy.hostVerdict('169.254.169.254')).toMatchObject({ kind: 'refused' });
      expect(policy.addressesRefusal('rebind.example', [{ address: '169.254.169.254' }])).toContain('cloud metadata');
      expect(policy.hostVerdict('metadata.google.internal')).toMatchObject({ kind: 'refused' });
    });
  });

  describe('allow and deny entries', () => {
    const policy = new EgressPolicy({
      allow: ['billing.internal', '*.svc.cluster.local', '10.20.0.0/16', '169.254.169.254'],
      deny: ['blocked.example.com', '*.untrusted.example', '203.0.113.0/24', '10.20.9.0/24'],
    });

    it('allows a listed host without resolving it, and a subdomain a wildcard names', () => {
      expect(policy.hostVerdict('billing.internal')).toEqual({ kind: 'allowed' });
      expect(policy.hostVerdict('orders.svc.cluster.local')).toEqual({ kind: 'allowed' });
      expect(policy.hostVerdict('svc.cluster.local')).toEqual({ kind: 'resolve' });
    });

    it('allows the addresses an allow CIDR or IP names, metadata included', () => {
      expect(policy.addressesRefusal('db.internal', [{ address: '10.20.3.4' }])).toBeUndefined();
      expect(policy.hostVerdict('169.254.169.254')).toEqual({ kind: 'allowed' });
    });

    it('refuses what a deny entry lists, over an allow entry', () => {
      expect(policy.hostVerdict('blocked.example.com')).toEqual({
        kind: 'refused',
        reason: 'fetch.egress.deny lists blocked.example.com',
      });
      expect(policy.hostVerdict('api.untrusted.example')).toMatchObject({ kind: 'refused' });
      expect(policy.addressesRefusal('api.example.com', PUBLIC)).toContain(
        'listed in fetch.egress.deny (203.0.113.0/24)',
      );
      expect(policy.addressesRefusal('db.internal', [{ address: '10.20.9.1' }])).toContain('fetch.egress.deny');
    });
  });
});
