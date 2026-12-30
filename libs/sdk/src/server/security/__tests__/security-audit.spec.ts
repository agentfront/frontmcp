import {
  auditSecurityDefaults,
  logSecurityFindings,
  resolveBindAddress,
  type SecurityAuditConfig,
  type SecurityFinding,
} from '../security-audit';

describe('auditSecurityDefaults()', () => {
  it('returns no findings in development mode (non-distributed)', () => {
    const findings = auditSecurityDefaults({}, false);
    expect(findings).toEqual([]);
  });

  it('returns findings in production mode', () => {
    const findings = auditSecurityDefaults({}, true);
    expect(findings.length).toBeGreaterThan(0);
  });

  it('returns findings in distributed mode even if not production', () => {
    const findings = auditSecurityDefaults({ deploymentMode: 'distributed' }, false);
    expect(findings.length).toBeGreaterThan(0);
  });

  describe('CORS audit', () => {
    // The audit must match ExpressHostAdapter, which installs the CORS middleware only when
    // `origin` is neither undefined nor false. Every config below that yields no middleware has to
    // report CORS_DISABLED, or the audit tells operators they have CORS when they do not.
    it.each([
      ['omitted', undefined],
      ['false', false as const],
      ['an empty object', {}],
      ['an explicit origin: false', { origin: false }],
    ])('reports %s as no-CORS-headers, not a permissive or configured state', (_label, cors) => {
      const findings = auditSecurityDefaults({ cors }, true);

      expect(findings).toContainEqual(expect.objectContaining({ code: 'CORS_DISABLED', level: 'info' }));
      expect(findings).not.toContainEqual(expect.objectContaining({ code: 'CORS_CONFIGURED' }));
      expect(findings.filter((f) => f.level === 'warn' && f.code.startsWith('CORS_'))).toEqual([]);
    });

    it('warns when origin is explicitly true', () => {
      const findings = auditSecurityDefaults({ cors: { origin: true } }, true);

      expect(findings).toContainEqual(expect.objectContaining({ code: 'CORS_ORIGIN_TRUE', level: 'warn' }));
    });

    it('still warns about an explicit origin=true under strict mode — strict does not touch CORS', () => {
      const findings = auditSecurityDefaults({ cors: { origin: true }, security: { strict: true } }, true);

      expect(findings).toContainEqual(expect.objectContaining({ code: 'CORS_ORIGIN_TRUE', level: 'warn' }));
    });

    it('info when CORS is explicitly configured', () => {
      const findings = auditSecurityDefaults({ cors: { origin: 'https://example.com' } }, true);

      expect(findings).toContainEqual(expect.objectContaining({ code: 'CORS_CONFIGURED', level: 'info' }));
    });
  });

  describe('bind address audit', () => {
    it('warns when bound to 0.0.0.0 in non-distributed mode', () => {
      const findings = auditSecurityDefaults({ resolvedBindAddress: '0.0.0.0' }, true);
      expect(findings).toContainEqual(expect.objectContaining({ code: 'BIND_ALL_INTERFACES', level: 'warn' }));
    });

    it('info when bound to 0.0.0.0 in distributed mode', () => {
      const findings = auditSecurityDefaults({ resolvedBindAddress: '0.0.0.0', deploymentMode: 'distributed' }, true);
      expect(findings).toContainEqual(
        expect.objectContaining({ code: 'BIND_ALL_INTERFACES_DISTRIBUTED', level: 'info' }),
      );
    });

    it('info when bound to loopback', () => {
      const findings = auditSecurityDefaults({ resolvedBindAddress: '127.0.0.1' }, true);
      const bindFinding = findings.find((f) => f.code === 'BIND_RESTRICTED');
      expect(bindFinding).toBeDefined();
    });

    it('falls back to the loopback default when no resolved address is passed', () => {
      const findings = auditSecurityDefaults({}, true);
      expect(findings.find((f) => f.code === 'BIND_RESTRICTED')).toBeDefined();
      expect(findings.find((f) => f.code === 'BIND_ALL_INTERFACES')).toBeUndefined();
    });
  });

  describe('DNS rebinding audit', () => {
    it('warns only when DNS rebinding protection is explicitly disabled', () => {
      const findings = auditSecurityDefaults({ security: { dnsRebindingProtection: { enabled: false } } }, true);
      expect(findings).toContainEqual(expect.objectContaining({ code: 'DNS_REBINDING_UNPROTECTED', level: 'warn' }));
    });

    it('does not warn while host checks are enforced by default (#646)', () => {
      const findings = auditSecurityDefaults({}, true);
      expect(findings.find((f) => f.code === 'DNS_REBINDING_UNPROTECTED')).toBeUndefined();
      expect(findings).toContainEqual(expect.objectContaining({ code: 'DNS_REBINDING_PROTECTED', level: 'info' }));
    });

    it('does not warn when an allow-list is configured without an explicit enabled flag', () => {
      const findings = auditSecurityDefaults(
        { security: { dnsRebindingProtection: { allowedHosts: ['api.example.com'] } } },
        true,
      );
      expect(findings.find((f) => f.code === 'DNS_REBINDING_UNPROTECTED')).toBeUndefined();
    });

    it('info when DNS rebinding protection is enabled', () => {
      const config: SecurityAuditConfig = {
        security: { dnsRebindingProtection: { enabled: true } },
      };
      const findings = auditSecurityDefaults(config, true);
      const dnsFinding = findings.find((f) => f.code === 'DNS_REBINDING_PROTECTED');
      expect(dnsFinding).toBeDefined();
    });

    describe('reports what the host adapter enforces (#680)', () => {
      const originalAllowedHosts = process.env['FRONTMCP_ALLOWED_HOSTS'];
      afterEach(() => {
        if (originalAllowedHosts === undefined) delete process.env['FRONTMCP_ALLOWED_HOSTS'];
        else process.env['FRONTMCP_ALLOWED_HOSTS'] = originalAllowedHosts;
      });

      const dnsFinding = (config: SecurityAuditConfig) =>
        auditSecurityDefaults(config, true).find((f) => f.code.startsWith('DNS_REBINDING'));

      it.each(['0.0.0.0', '::', '10.0.0.5'])(
        'does not claim protection on a routable bind (%s) with no allowed hosts',
        (address) => {
          delete process.env['FRONTMCP_ALLOWED_HOSTS'];
          const finding = dnsFinding({ resolvedBindAddress: address });
          expect(finding?.code).toBe('DNS_REBINDING_NOT_ENFORCED');
          expect(finding?.message).toContain(address);
          expect(finding?.recommendation).toContain('allowedHosts');
        },
      );

      it('reports protection on a routable bind once allowedHosts is configured', () => {
        const finding = dnsFinding({
          resolvedBindAddress: '0.0.0.0',
          security: { dnsRebindingProtection: { allowedHosts: ['mcp.example.com'] } },
        });
        expect(finding?.code).toBe('DNS_REBINDING_PROTECTED');
      });

      it('reports protection on a routable bind when only allowedOrigins is configured', () => {
        const finding = dnsFinding({
          resolvedBindAddress: '0.0.0.0',
          security: { dnsRebindingProtection: { allowedOrigins: ['https://app.example.com'] } },
        });
        expect(finding?.code).toBe('DNS_REBINDING_PROTECTED');
      });

      it('reports protection on a routable bind when FRONTMCP_ALLOWED_HOSTS is set', () => {
        process.env['FRONTMCP_ALLOWED_HOSTS'] = 'mcp.example.com';
        expect(dnsFinding({ resolvedBindAddress: '0.0.0.0' })?.code).toBe('DNS_REBINDING_PROTECTED');
      });

      it('reports the derived loopback allow-list on a loopback bind', () => {
        delete process.env['FRONTMCP_ALLOWED_HOSTS'];
        const finding = dnsFinding({ resolvedBindAddress: '127.0.0.1' });
        expect(finding?.code).toBe('DNS_REBINDING_PROTECTED');
        expect(finding?.message).toContain('loopback');
        expect(finding?.message).toContain('Host and Origin headers are checked');
      });

      it('says Origin is not checked on a loopback bind when CORS admits every origin', () => {
        delete process.env['FRONTMCP_ALLOWED_HOSTS'];
        const finding = dnsFinding({ resolvedBindAddress: '127.0.0.1', cors: { origin: true } });
        expect(finding?.message).toContain('Origin is not checked');
      });

      it('says a Unix socket has no Host to check', () => {
        delete process.env['FRONTMCP_ALLOWED_HOSTS'];
        const finding = dnsFinding({ resolvedBindAddress: '127.0.0.1', socketPath: '/tmp/mcp.sock' });
        expect(finding?.code).toBe('DNS_REBINDING_NOT_APPLICABLE');
      });

      it('keeps the explicit opt-out a warning', () => {
        expect(
          dnsFinding({ resolvedBindAddress: '0.0.0.0', security: { dnsRebindingProtection: { enabled: false } } }),
        ).toMatchObject({ code: 'DNS_REBINDING_UNPROTECTED', level: 'warn' });
      });

      it('does not offer allowedHosts as a way out of the opt-out, which the adapter ignores', () => {
        const finding = dnsFinding({
          resolvedBindAddress: '0.0.0.0',
          security: { dnsRebindingProtection: { enabled: false } },
        });
        expect(finding?.recommendation).toMatch(/^Remove `enabled: false`/);
        expect(finding?.recommendation).not.toMatch(/\bor set security\.dnsRebindingProtection\.allowedHosts/);
      });
    });
  });

  describe('strict mode', () => {
    it('shows strict mode enabled when strict is true', () => {
      const config: SecurityAuditConfig = {
        security: { strict: true, dnsRebindingProtection: { enabled: true } },
      };
      const findings = auditSecurityDefaults(config, true);
      const strictFinding = findings.find((f) => f.code === 'STRICT_MODE_ENABLED');
      expect(strictFinding).toBeDefined();
    });

    it('does not claim loopback binding in distributed mode, where strict still binds 0.0.0.0', () => {
      const findings = auditSecurityDefaults(
        { security: { strict: true }, deploymentMode: 'distributed', resolvedBindAddress: '0.0.0.0' },
        true,
      );
      const strictFinding = findings.find((f) => f.code === 'STRICT_MODE_ENABLED');

      expect(strictFinding).toBeDefined();
      expect(strictFinding?.message).not.toContain('loopback');
      expect(strictFinding?.message).toContain('DNS rebinding protection');
    });

    it('still names loopback binding for a standalone strict deployment', () => {
      const findings = auditSecurityDefaults({ security: { strict: true } }, true);
      const strictFinding = findings.find((f) => f.code === 'STRICT_MODE_ENABLED');

      expect(strictFinding?.message).toContain('loopback binding');
    });

    it('shows strict mode hint when strict is not set', () => {
      const findings = auditSecurityDefaults({}, true);
      const hintFinding = findings.find((f) => f.code === 'STRICT_MODE_HINT');
      expect(hintFinding).toBeDefined();
    });

    it('does not emit CORS or DNS warnings when strict mode is enabled', () => {
      const config: SecurityAuditConfig = {
        security: { strict: true },
      };
      const findings = auditSecurityDefaults(config, true);

      const corsWarn = findings.find((f) => f.level === 'warn' && f.code.startsWith('CORS_'));
      const dnsWarn = findings.find((f) => f.code === 'DNS_REBINDING_UNPROTECTED');
      expect(corsWarn).toBeUndefined();
      expect(dnsWarn).toBeUndefined();

      const strictEnabled = findings.find((f) => f.code === 'STRICT_MODE_ENABLED');
      expect(strictEnabled).toBeDefined();
    });
  });
});

describe('logSecurityFindings()', () => {
  it('logs warnings and info messages', () => {
    const logger = { info: jest.fn(), warn: jest.fn() };
    const findings: SecurityFinding[] = [
      { level: 'warn', code: 'TEST_WARN', message: 'test warning' },
      { level: 'info', code: 'TEST_INFO', message: 'test info' },
    ];

    logSecurityFindings(findings, logger);

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledTimes(1);
  });

  it('includes recommendation when present', () => {
    const logger = { info: jest.fn(), warn: jest.fn() };
    const findings: SecurityFinding[] = [{ level: 'warn', code: 'TEST', message: 'msg', recommendation: 'fix it' }];

    logSecurityFindings(findings, logger);

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('fix it'));
  });

  it('does nothing with empty findings', () => {
    const logger = { info: jest.fn(), warn: jest.fn() };
    logSecurityFindings([], logger);

    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('resolveBindAddress()', () => {
  // BREAKING in v1.x: the default was 0.0.0.0. A server that did not mention security bound every
  // interface, which is how an unauthenticated MCP endpoint ended up reachable from the network in a
  // downstream consumer. Loopback is the safe default; `bindAddress: 'all'`, FRONTMCP_BIND_ADDRESS,
  // and a distributed build (FRONTMCP_DEPLOYMENT_MODE=distributed) are the documented ways back.
  const originalEnv = process.env['FRONTMCP_BIND_ADDRESS'];

  beforeEach(() => {
    delete process.env['FRONTMCP_BIND_ADDRESS'];
  });

  afterAll(() => {
    if (originalEnv === undefined) delete process.env['FRONTMCP_BIND_ADDRESS'];
    else process.env['FRONTMCP_BIND_ADDRESS'] = originalEnv;
  });

  it('returns loopback by default — a server that says nothing is local-only', () => {
    expect(resolveBindAddress()).toBe('127.0.0.1');
  });

  it('still binds all interfaces for a distributed deployment', () => {
    expect(resolveBindAddress(undefined, 'distributed')).toBe('0.0.0.0');
  });

  it('an explicit bindAddress is unaffected by the new default', () => {
    expect(resolveBindAddress({ bindAddress: 'all' })).toBe('0.0.0.0');
    expect(resolveBindAddress({ bindAddress: '10.0.0.5' })).toBe('10.0.0.5');
  });

  it('returns loopback when strict in standalone mode', () => {
    expect(resolveBindAddress({ strict: true }, 'standalone')).toBe('127.0.0.1');
  });

  it('returns 0.0.0.0 when strict in distributed mode', () => {
    expect(resolveBindAddress({ strict: true }, 'distributed')).toBe('0.0.0.0');
  });

  it('resolves loopback keyword', () => {
    expect(resolveBindAddress({ bindAddress: 'loopback' })).toBe('127.0.0.1');
  });

  it('resolves all keyword', () => {
    expect(resolveBindAddress({ bindAddress: 'all' })).toBe('0.0.0.0');
  });

  it('passes through specific IP', () => {
    expect(resolveBindAddress({ bindAddress: '192.168.1.1' })).toBe('192.168.1.1');
  });

  it('explicit bindAddress takes priority over strict', () => {
    expect(resolveBindAddress({ strict: true, bindAddress: 'all' }, 'standalone')).toBe('0.0.0.0');
  });

  describe('FRONTMCP_BIND_ADDRESS', () => {
    // The container opt-in: a Dockerfile cannot reach into the server's TypeScript config, so
    // without this a published port reaches a process listening only on 127.0.0.1.
    it('binds all interfaces when set to all', () => {
      process.env['FRONTMCP_BIND_ADDRESS'] = 'all';
      expect(resolveBindAddress()).toBe('0.0.0.0');
    });

    it('resolves the loopback keyword and a literal address', () => {
      process.env['FRONTMCP_BIND_ADDRESS'] = 'loopback';
      expect(resolveBindAddress()).toBe('127.0.0.1');
      process.env['FRONTMCP_BIND_ADDRESS'] = '10.1.2.3';
      expect(resolveBindAddress()).toBe('10.1.2.3');
    });

    it('tolerates surrounding whitespace', () => {
      process.env['FRONTMCP_BIND_ADDRESS'] = '  all  ';
      expect(resolveBindAddress()).toBe('0.0.0.0');
    });

    it('is ignored when empty', () => {
      process.env['FRONTMCP_BIND_ADDRESS'] = '   ';
      expect(resolveBindAddress()).toBe('127.0.0.1');
    });

    it('loses to an explicit bindAddress — config is the more specific statement', () => {
      process.env['FRONTMCP_BIND_ADDRESS'] = 'all';
      expect(resolveBindAddress({ bindAddress: 'loopback' })).toBe('127.0.0.1');
    });

    it('beats strict mode and the deployment mode', () => {
      process.env['FRONTMCP_BIND_ADDRESS'] = 'all';
      expect(resolveBindAddress({ strict: true }, 'standalone')).toBe('0.0.0.0');
      process.env['FRONTMCP_BIND_ADDRESS'] = 'loopback';
      expect(resolveBindAddress(undefined, 'distributed')).toBe('127.0.0.1');
    });
  });
});

describe('auditSecurityDefaults() on a server reachable beyond loopback', () => {
  const codes = (findings: SecurityFinding[]) => findings.map((finding) => finding.code);

  it.each([
    ['development', 'development', 'NODE_ENV is "development"'],
    ['test', 'test', 'NODE_ENV is "test"'],
    ['unset, with FRONTMCP_DEV', undefined, 'FRONTMCP_DEV is set'],
  ])('warns in development (NODE_ENV %s) and names the safeguards that are off', (_label, nodeEnv, mode) => {
    const findings = auditSecurityDefaults({ resolvedBindAddress: '0.0.0.0', nodeEnv }, false);
    const warning = findings.find((finding) => finding.code === 'NODE_ENV_NOT_PRODUCTION');

    expect(warning?.level).toBe('warn');
    expect(warning?.message).toContain(mode);
    expect(warning?.message).toContain('binds 0.0.0.0');
    expect(warning?.message).toContain('stack traces');
    expect(warning?.message).toContain('/oauth/register');
    expect(warning?.recommendation).toBe('Leave NODE_ENV unset or set it to production, and unset FRONTMCP_DEV.');
  });

  it('warns for a loopback bind published at a public URL', () => {
    const findings = auditSecurityDefaults({ publicUrl: 'https://mcp.example.com' }, false);

    expect(findings.find((finding) => finding.code === 'NODE_ENV_NOT_PRODUCTION')?.message).toContain(
      'is published at https://mcp.example.com',
    );
  });

  it('warns for a Unix socket published at a public URL', () => {
    const findings = auditSecurityDefaults(
      { socketPath: '/tmp/mcp.sock', publicUrl: 'https://mcp.example.com', publicMetricsPath: '/metrics' },
      false,
    );

    expect(codes(findings)).toEqual(expect.arrayContaining(['NODE_ENV_NOT_PRODUCTION', 'METRICS_PUBLIC']));
    expect(findings.find((finding) => finding.code === 'METRICS_PUBLIC')?.message).toContain(
      'is published at https://mcp.example.com',
    );
  });

  it.each<[string, SecurityAuditConfig, boolean]>([
    ['a loopback bind', { resolvedBindAddress: '127.0.0.1' }, false],
    ['a loopback public URL', { publicUrl: 'http://localhost:3000' }, false],
    ['a Unix socket', { resolvedBindAddress: '0.0.0.0', socketPath: '/tmp/mcp.sock' }, false],
    ['production', { resolvedBindAddress: '0.0.0.0', nodeEnv: 'production' }, true],
    ['NODE_ENV unset, which is production', { resolvedBindAddress: '0.0.0.0' }, true],
    ['a misspelling, which is production', { resolvedBindAddress: '0.0.0.0', nodeEnv: 'prod' }, true],
  ])('stays quiet on %s', (_label, config, isProduction) => {
    expect(codes(auditSecurityDefaults(config, isProduction))).not.toContain('NODE_ENV_NOT_PRODUCTION');
  });

  it('warns when /metrics answers every caller, in production too', () => {
    const findings = auditSecurityDefaults(
      { resolvedBindAddress: '0.0.0.0', nodeEnv: 'production', publicMetricsPath: '/metrics' },
      true,
    );

    expect(findings).toContainEqual(expect.objectContaining({ code: 'METRICS_PUBLIC', level: 'warn' }));
  });

  it('warns when a reachable production server limits neither connections nor arriving bodies', () => {
    const reachable = { resolvedBindAddress: '0.0.0.0', nodeEnv: 'production' };

    expect(auditSecurityDefaults({ ...reachable, boundsOpenRequests: false }, true)).toContainEqual(
      expect.objectContaining({
        code: 'OPEN_REQUESTS_UNLIMITED',
        level: 'warn',
        recommendation: expect.stringContaining('http.maxPendingBodies'),
      }),
    );
    expect(codes(auditSecurityDefaults({ ...reachable, boundsOpenRequests: true }, true))).not.toContain(
      'OPEN_REQUESTS_UNLIMITED',
    );
    expect(codes(auditSecurityDefaults({ boundsOpenRequests: false }, true))).not.toContain('OPEN_REQUESTS_UNLIMITED');
  });

  it('stays quiet about /metrics on loopback or with a token', () => {
    expect(codes(auditSecurityDefaults({ publicMetricsPath: '/metrics' }, true))).not.toContain('METRICS_PUBLIC');
    expect(codes(auditSecurityDefaults({ resolvedBindAddress: '0.0.0.0' }, true))).not.toContain('METRICS_PUBLIC');
  });
});
