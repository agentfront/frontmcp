/**
 * Default allow-list derivation for DNS-rebinding protection
 * (GHSA-mc9g-v2cp-vfff).
 *
 * Protection is on by default, so the derived list has to be right with zero
 * configuration: it must cover every spelling a local client legitimately uses,
 * and it must NOT be enforced in the one case where it cannot be complete (a
 * routable bind, where the public hostname is unknowable from inside the
 * process) — otherwise a proxied deployment goes dark on a patch upgrade.
 */
import {
  allowedHostsFromEnv,
  corsAllowedOrigins,
  deriveAllowedHosts,
  deriveAllowedOrigins,
  isLoopbackAddress,
  isRoutableBind,
  loopbackNamesOf,
  loopbackPartnerOf,
  sharedHostnames,
  shouldEnforceDerivedHosts,
} from '../resolve-allowed-hosts';

describe('loopbackNamesOf', () => {
  it.each([
    ['127.0.0.1', '::1'],
    ['::1', '127.0.0.1'],
    ['0:0:0:0:0:0:0:1', '127.0.0.1'],
    ['127.0.0.2', undefined],
    ['0.0.0.0', undefined],
  ])('pairs %s with %s', (bindAddress, partner) => {
    expect(loopbackPartnerOf(bindAddress)).toBe(partner);
  });

  it.each([
    ['holds both addresses', 'held', ['localhost', '127.0.0.1', '[::1]']],
    ['finds no IPv6 loopback on the machine', 'absent', ['localhost', '127.0.0.1', '[::1]']],
    ['finds [::1] taken by another process', 'taken', ['127.0.0.1']],
    ['has not bound [::1] yet', 'pending', ['127.0.0.1']],
  ] as const)('answers the names of a 127.0.0.1 listener that %s', (_case, partner, names) => {
    expect(loopbackNamesOf('127.0.0.1', partner)).toEqual(names);
  });

  it('answers [::1] alone for an [::1] listener whose 127.0.0.1 is taken', () => {
    expect(loopbackNamesOf('::1', 'taken')).toEqual(['[::1]']);
  });

  it('keeps every loopback name for a bind without a partner address', () => {
    expect(loopbackNamesOf('0.0.0.0', 'absent')).toEqual(['localhost', '127.0.0.1', '[::1]']);
  });

  it('derives the Host and Origin lists from the names the listener answers under', () => {
    const loopbackNames = loopbackNamesOf('127.0.0.1', 'taken');

    expect(deriveAllowedHosts({ bindAddress: '127.0.0.1', port: 3000, loopbackNames })).toEqual([
      '127.0.0.1',
      '127.0.0.1:3000',
    ]);
    expect(deriveAllowedOrigins({ port: 3000, loopbackNames })).toEqual([
      'http://127.0.0.1:3000',
      'https://127.0.0.1:3000',
    ]);
  });
});

describe('isLoopbackAddress', () => {
  it.each([
    '127.0.0.1',
    '127.0.0.53',
    '::1',
    '[::1]',
    'localhost',
    'LOCALHOST',
    // Equivalent IPv6 spellings. Missing one would classify a loopback-only
    // listener as routable and silently disable the derived allow-list — on
    // exactly the server DNS rebinding targets.
    '0:0:0:0:0:0:0:1',
    '0000:0000:0000:0000:0000:0000:0000:0001',
    '[0:0:0:0:0:0:0:1]',
    '::ffff:127.0.0.1',
  ])('treats %s as loopback', (addr) => {
    expect(isLoopbackAddress(addr)).toBe(true);
  });

  it.each(['0.0.0.0', '::', '10.0.0.4', '192.168.1.10', '127.evil.example', '127.0.0.1.evil.example', undefined])(
    'treats %s as not loopback',
    (addr) => {
      expect(isLoopbackAddress(addr)).toBe(false);
    },
  );

  it('treats a shortened IPv4 loopback spelling as loopback', () => {
    expect(isLoopbackAddress('127.1')).toBe(true);
  });
});

describe('deriveAllowedHosts', () => {
  it('covers every loopback spelling, with and without the port', () => {
    const hosts = deriveAllowedHosts({ bindAddress: '127.0.0.1', port: 3000 });

    expect(hosts).toEqual(
      expect.arrayContaining(['localhost', 'localhost:3000', '127.0.0.1', '127.0.0.1:3000', '[::1]', '[::1]:3000']),
    );
  });

  it('adds a specific NIC address the server is bound to', () => {
    expect(deriveAllowedHosts({ bindAddress: '10.0.0.4', port: 8080 })).toEqual(
      expect.arrayContaining(['10.0.0.4', '10.0.0.4:8080']),
    );
  });

  it('brackets a bare IPv6 bind address', () => {
    expect(deriveAllowedHosts({ bindAddress: 'fd00::1', port: 8080 })).toEqual(
      expect.arrayContaining(['[fd00::1]', '[fd00::1]:8080']),
    );
  });

  it('does not add a wildcard bind as a host', () => {
    const hosts = deriveAllowedHosts({ bindAddress: '0.0.0.0', port: 3000 });
    expect(hosts).not.toContain('0.0.0.0');
    expect(hosts).not.toContain('0.0.0.0:3000');
  });

  it('adds the issuer host so a configured public name keeps working', () => {
    expect(deriveAllowedHosts({ bindAddress: '0.0.0.0', port: 8080, issuer: 'https://api.example.com' })).toEqual(
      expect.arrayContaining(['api.example.com', 'api.example.com:8080']),
    );
  });

  it('ignores an unparseable issuer instead of throwing', () => {
    expect(() => deriveAllowedHosts({ issuer: 'not a url', port: 3000 })).not.toThrow();
  });

  it('returns nothing for a unix-socket server (no TCP host to check)', () => {
    expect(deriveAllowedHosts({ socketPath: '/tmp/frontmcp.sock' })).toEqual([]);
  });

  it('includes explicitly supplied extra hosts', () => {
    expect(deriveAllowedHosts({ bindAddress: '0.0.0.0', extraHosts: ['api.example.com'] })).toContain(
      'api.example.com',
    );
  });
});

describe('shouldEnforceDerivedHosts', () => {
  it('enforces for a loopback bind — that is the DNS-rebinding threat model', () => {
    expect(shouldEnforceDerivedHosts({ bindAddress: '127.0.0.1', port: 3000 })).toBe(true);
  });

  it('does NOT enforce a derived list for a routable bind with no public name', () => {
    // Enforcing here would 403 every request arriving under the deployment's
    // real hostname — a proxied server would go dark on a patch upgrade.
    expect(shouldEnforceDerivedHosts({ bindAddress: '0.0.0.0', port: 3000 })).toBe(false);
  });

  it('enforces for a routable bind once the issuer names the public host', () => {
    expect(shouldEnforceDerivedHosts({ bindAddress: '0.0.0.0', issuer: 'https://api.example.com' })).toBe(true);
  });

  it('does NOT enforce on an unusable issuer', () => {
    // An unparseable issuer would flip enforcement on while deriveAllowedHosts
    // drops it — leaving a loopback-only list that 403s every real request.
    expect(shouldEnforceDerivedHosts({ bindAddress: '0.0.0.0', issuer: 'not a url' })).toBe(false);
    expect(shouldEnforceDerivedHosts({ bindAddress: '0.0.0.0', issuer: '' })).toBe(false);
  });

  it('does NOT enforce on blank extra hosts', () => {
    expect(shouldEnforceDerivedHosts({ bindAddress: '0.0.0.0', extraHosts: ['   '] })).toBe(false);
  });

  it('classifies an expanded IPv6 loopback bind as loopback', () => {
    expect(shouldEnforceDerivedHosts({ bindAddress: '0:0:0:0:0:0:0:1', port: 3000 })).toBe(true);
  });

  it('enforces for a routable bind once hosts are supplied explicitly', () => {
    expect(shouldEnforceDerivedHosts({ bindAddress: '0.0.0.0', extraHosts: ['api.example.com'] })).toBe(true);
  });

  it('does not enforce for a unix-socket server', () => {
    expect(shouldEnforceDerivedHosts({ socketPath: '/tmp/frontmcp.sock' })).toBe(false);
  });

  it('does not enforce when the listening port is unknown', () => {
    // A `Host` header carries the port for every non-default port, so a
    // port-less derived list would reject every real request. A host that does
    // not tell the adapter what it listens on gets no derived enforcement.
    expect(shouldEnforceDerivedHosts({ bindAddress: '127.0.0.1' })).toBe(false);
    expect(shouldEnforceDerivedHosts({})).toBe(false);
  });

  it('still enforces without a port once a public name is supplied', () => {
    expect(shouldEnforceDerivedHosts({ issuer: 'https://api.example.com' })).toBe(true);
  });
});

describe('isRoutableBind', () => {
  it('is the inverse of loopback for a known address', () => {
    expect(isRoutableBind('0.0.0.0')).toBe(true);
    expect(isRoutableBind('127.0.0.1')).toBe(false);
  });

  it('treats an unknown address as not routable (nothing to enforce against)', () => {
    expect(isRoutableBind(undefined)).toBe(false);
  });
});

describe('allowedHostsFromEnv', () => {
  it('parses a comma-separated list', () => {
    expect(allowedHostsFromEnv({ FRONTMCP_ALLOWED_HOSTS: 'a.example, b.example:8080' })).toEqual([
      'a.example',
      'b.example:8080',
    ]);
  });

  it('returns undefined when unset or blank, so derivation still applies', () => {
    expect(allowedHostsFromEnv({})).toBeUndefined();
    expect(allowedHostsFromEnv({ FRONTMCP_ALLOWED_HOSTS: '   ' })).toBeUndefined();
    expect(allowedHostsFromEnv({ FRONTMCP_ALLOWED_HOSTS: ' , , ' })).toBeUndefined();
  });
});

describe('deriveAllowedOrigins', () => {
  it('names http and https on every loopback spelling with the bound port', () => {
    expect(deriveAllowedOrigins({ port: 3000 })).toEqual([
      'http://localhost:3000',
      'http://127.0.0.1:3000',
      'http://[::1]:3000',
      'https://localhost:3000',
      'https://127.0.0.1:3000',
      'https://[::1]:3000',
    ]);
  });

  it('adds the issuer origin and the extra origins', () => {
    expect(
      deriveAllowedOrigins({
        port: 3000,
        issuer: 'https://mcp.example.com/base',
        extraOrigins: [' https://app.example.com ', ''],
      }),
    ).toEqual(expect.arrayContaining(['https://mcp.example.com', 'https://app.example.com']));
  });

  it('ignores an unparseable issuer', () => {
    expect(deriveAllowedOrigins({ port: 3000, issuer: 'not a url' })).toHaveLength(6);
  });
});

describe('corsAllowedOrigins', () => {
  it('admits no extra origin when CORS is off', () => {
    expect(corsAllowedOrigins(undefined)).toEqual([]);
    expect(corsAllowedOrigins(false)).toEqual([]);
    expect(corsAllowedOrigins({ origin: false })).toEqual([]);
  });

  it('lists the origins a string or an array names', () => {
    expect(corsAllowedOrigins({ origin: 'https://app.example.com' })).toEqual(['https://app.example.com']);
    expect(corsAllowedOrigins({ origin: ['https://a.example', 'https://b.example'] })).toEqual([
      'https://a.example',
      'https://b.example',
    ]);
  });

  it.each([true, '*', ['https://a.example', '*'], () => undefined])('admits any origin for %p', (origin) => {
    expect(corsAllowedOrigins({ origin: origin as never })).toBeUndefined();
  });
});

describe('sharedHostnames', () => {
  it('names each hostname both lists hold, whatever their ports and case', () => {
    expect(
      sharedHostnames(
        ['localhost:3001', 'Content.Example.com', '[::1]:3001', 'files.example.com'],
        ['localhost', 'localhost:3000', 'content.example.com:443', '[::1]:3000'],
      ),
    ).toEqual(['localhost', 'content.example.com', '[::1]']);
  });

  it('names none for lists of different hosts, or an empty one', () => {
    expect(sharedHostnames(['content.example.com'], ['app.example.com'])).toEqual([]);
    expect(sharedHostnames(['127.0.0.1:3001'], ['localhost:3000'])).toEqual([]);
    expect(sharedHostnames([], ['localhost'])).toEqual([]);
  });
});
