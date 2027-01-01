/**
 * `fetch.egress` (#1645, BC2-028): by default `this.fetch()` refuses loopback, private, link-local and cloud metadata
 * destinations. `allowPrivate` opens loopback and private ranges, never link-local or metadata; an `allow` entry opens
 * what it names, and a `deny` entry wins over both: a deny address entry applies to the DNS answer of an allowed host too.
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
      expect(policy.hostVerdict('Metadata.google.internal..')).toMatchObject({ kind: 'refused' });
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

    it('allows a subdomain a wildcard names, and resolves a host no entry names', () => {
      expect(policy.addressesRefusal('orders.svc.cluster.local', [{ address: '10.30.0.1' }])).toBeUndefined();
      expect(policy.addressesRefusal('svc.cluster.local', [{ address: '10.30.0.1' }])).toContain('private address');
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

    it('refuses a denied IPv4 address in an IPv6 address that carries it, over an allow entry', () => {
      const carrying = ['64:ff9b::203.0.113.7', '::ffff:203.0.113.7', '::ffff:0:203.0.113.7', '2002:cb00:7107::1'];
      for (const address of carrying) {
        expect(policy.addressesRefusal('api.example.com', [{ address }])).toContain('203.0.113.0/24');
        expect(policy.addressesRefusal('billing.internal', [{ address }])).toContain('203.0.113.0/24');
        expect(policy.hostVerdict(`[${address}]`)).toMatchObject({ kind: 'refused' });
      }
      expect(policy.addressesRefusal('api.example.com', [{ address: '64:ff9b::8.8.8.8' }])).toBeUndefined();
    });

    it.each([
      ['203.000.113.0/24', '203.0.113.7'],
      ['203.0.113.0 /24', '203.0.113.7'],
      ['203.0.113.007', '203.0.113.7'],
      ['::ffff:203.0.113.0/120', '203.0.113.7'],
      ['[2001:db8::7]', '2001:db8::7'],
      ['2001:db8:64::203.0.113.0/120', '2001:db8:64::cb00:7107'],
    ])('reads the address entry %s', (entry, address) => {
      expect(new EgressPolicy({ deny: [entry] }).addressesRefusal('api.example.com', [{ address }])).toContain(
        `${address}, listed in fetch.egress.deny`,
      );
    });

    it('resolves a listed host, since a deny address entry still applies to it', () => {
      expect(policy.hostVerdict('billing.internal')).toEqual({ kind: 'resolve' });
      expect(policy.addressesRefusal('billing.internal', [{ address: '203.0.113.7' }])).toBe(
        'billing.internal resolves to 203.0.113.7, listed in fetch.egress.deny (203.0.113.0/24)',
      );
    });

    it('applies only the deny entries to the addresses of a listed host', () => {
      expect(policy.addressesRefusal('billing.internal', [{ address: '10.1.2.3' }])).toBeUndefined();
      expect(policy.addressesRefusal('orders.svc.cluster.local', [{ address: '127.0.0.1' }])).toBeUndefined();
      expect(policy.addressesRefusal('orders.svc.cluster.local', [{ address: '10.20.9.4' }])).toContain(
        'fetch.egress.deny (10.20.9.0/24)',
      );
    });
  });

  describe('allow entries without deny address entries', () => {
    const policy = new EgressPolicy({ allow: ['billing.internal'], deny: ['blocked.example.com'] });

    it('allows a listed host without resolving it', () => {
      expect(policy.hostVerdict('billing.internal')).toEqual({ kind: 'allowed' });
    });
  });

  describe('allowPrivate with a deny address entry', () => {
    const policy = new EgressPolicy({ allowPrivate: true, deny: ['127.0.0.2'] });

    it('resolves localhost, so the deny entry applies to it', () => {
      expect(policy.hostVerdict('localhost')).toEqual({ kind: 'resolve' });
      expect(policy.addressesRefusal('localhost', [{ address: '127.0.0.1' }])).toBeUndefined();
      expect(policy.addressesRefusal('localhost', [{ address: '127.0.0.2' }])).toContain('fetch.egress.deny');
    });
  });
});
