import { assertionGrantsConfigSchema } from '../../../options/shared.schemas';
import { wagEntryOverlap, wagEntryProblems, wagIssuerProblem, wagMatchClaimProblem } from '../wag.config';
import { WAG_GRANT_PROFILE, WAG_JWT_TYPE, WAG_TOKEN_TYPE } from '../wag.constants';
import { wagEntrySchema } from '../wag.schema';

const ENTRY = {
  profile: 'wag' as const,
  id: 'acme',
  issuer: 'https://wip.example.com',
  jwksUri: 'https://wip.example.com/jwks',
};

function issuesOf(input: Record<string, unknown>): string[] {
  const result = wagEntrySchema.safeParse(input);
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
}

function withNodeEnv<T>(value: string, run: () => T): T {
  const previous = process.env['NODE_ENV'];
  process.env['NODE_ENV'] = value;
  try {
    return run();
  } finally {
    process.env['NODE_ENV'] = previous;
  }
}

describe('WAG constants', () => {
  it('names the grant profile, token type and typ of WAG -02', () => {
    expect(WAG_GRANT_PROFILE).toBe('urn:ietf:params:oauth:grant-profile:wag');
    expect(WAG_TOKEN_TYPE).toBe('urn:ietf:params:oauth:token-type:wag');
    expect(WAG_JWT_TYPE).toBe('oauth-wag+jwt');
  });
});

describe('wagEntrySchema', () => {
  it('accepts an entry with an id, an issuer and one key source', () => {
    expect(issuesOf(ENTRY)).toEqual([]);
    expect(issuesOf({ ...ENTRY, issuer: 'https://wip.example.com/tenants/acme' })).toEqual([]);
    expect(issuesOf({ ...ENTRY, jwksUri: undefined, discovery: true })).toEqual([]);
  });

  it('keeps the issuer exactly as written', () => {
    expect(wagEntrySchema.parse(ENTRY).issuer).toBe('https://wip.example.com');
  });

  it('refuses an entry without id, or with an id outside [a-z0-9-]{1,64}', () => {
    expect(issuesOf({ ...ENTRY, id: undefined }).length).toBeGreaterThan(0);
    expect(issuesOf({ ...ENTRY, id: 'Acme' }).join()).toContain('id must match');
    expect(issuesOf({ ...ENTRY, id: 'a'.repeat(65) }).join()).toContain('id must match');
  });

  it('refuses a subjectPrefix', () => {
    expect(issuesOf({ ...ENTRY, subjectPrefix: 'acme:' }).join()).toContain('no subjectPrefix');
  });

  it.each([
    ['https://user@wip.example.com/', 'userinfo'],
    ['https://wip.example.com:443/', 'normalized form'],
    ['HTTPS://Wip.example.com/', 'normalized form'],
    ['https://bücher.example/', 'ASCII'],
    ['https://wip.example.com/?tenant=1', 'query'],
    ['https://wip.example.com/#a', 'fragment'],
    ['http://wip.example.com/', 'https'],
    ['not a url', 'ASCII'],
  ])('refuses the issuer %s', (issuer, message) => {
    expect(issuesOf({ ...ENTRY, issuer }).join()).toContain(message);
  });

  it('refuses two key sources, and no key source', () => {
    const message = 'exactly one of jwks, jwksUri and discovery';
    expect(issuesOf({ ...ENTRY, discovery: true }).join()).toContain(message);
    expect(issuesOf({ ...ENTRY, jwks: { keys: [{ kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }] } }).join()).toContain(
      message,
    );
    expect(issuesOf({ ...ENTRY, jwksUri: undefined }).join()).toContain(message);
  });

  it('refuses an http loopback issuer without allowLoopback, accepts it with, and refuses it in production', () => {
    const loopback = { ...ENTRY, issuer: 'http://127.0.0.1:8080', jwksUri: 'http://127.0.0.1:8080/jwks' };
    withNodeEnv('test', () => {
      expect(issuesOf(loopback).join()).toContain('allowLoopback');
      expect(issuesOf({ ...loopback, allowLoopback: true })).toEqual([]);
    });
    withNodeEnv('production', () => {
      expect(issuesOf({ ...loopback, allowLoopback: true }).join()).toContain('production');
    });
  });

  it('refuses allowLoopback on a stored entry', () => {
    const problems = wagEntryProblems(
      { ...ENTRY, issuer: 'http://localhost:8080', jwksUri: 'http://localhost:8080/jwks', allowLoopback: true },
      { stored: true, production: false },
    );
    expect(problems.join()).toContain('static entries only');
  });

  it('refuses http on a host that is not loopback, even with allowLoopback', () => {
    expect(issuesOf({ ...ENTRY, issuer: 'http://wip.example.com', allowLoopback: true }).join()).toContain(
      'loopback host',
    );
  });

  it.each(['aud_tenant', 'nickname', '__proto__', 'a.b', 'iss', 'sub', 'cnf', '1tenant'])(
    'refuses match.claim %s',
    (claim) => {
      expect(issuesOf({ ...ENTRY, match: { claim, value: 'acme' } }).join()).toContain('match.claim');
    },
  );

  it('accepts match.claim tenant', () => {
    expect(issuesOf({ ...ENTRY, match: { claim: 'tenant', value: '123' } })).toEqual([]);
    expect(wagMatchClaimProblem('workspace_id')).toBeUndefined();
  });

  it('refuses tenant with audTenants', () => {
    expect(issuesOf({ ...ENTRY, tenant: 'acme', audTenants: { 'acme-prod': 't1' } }).join()).toContain(
      'tenant or audTenants',
    );
    expect(issuesOf({ ...ENTRY, audTenants: { 'acme-prod': 't1', 'acme-stg': 't2' } })).toEqual([]);
  });

  it('refuses maxAssertionLifetimeSeconds 301 and accessTokenTtlSeconds 3601', () => {
    expect(issuesOf({ ...ENTRY, maxAssertionLifetimeSeconds: 301 }).join()).toContain('maxAssertionLifetimeSeconds');
    expect(issuesOf({ ...ENTRY, accessTokenTtlSeconds: 3601 }).join()).toContain('accessTokenTtlSeconds');
    expect(issuesOf({ ...ENTRY, maxAssertionLifetimeSeconds: 300, accessTokenTtlSeconds: 3600 })).toEqual([]);
  });

  it('refuses scopes that are not literal scope tokens, and offline_access', () => {
    expect(issuesOf({ ...ENTRY, scopes: ['tickets:*'] }).join()).toContain('literal');
    expect(issuesOf({ ...ENTRY, scopes: ['a b'] }).join()).toContain('literal');
    expect(issuesOf({ ...ENTRY, scopes: ['offline_access'] }).join()).toContain('offline_access');
    expect(issuesOf({ ...ENTRY, scopes: ['tickets:read'] })).toEqual([]);
  });

  it('refuses a symmetric algorithm and an inline key set with a private key or more than 20 keys', () => {
    expect(issuesOf({ ...ENTRY, algorithms: ['HS256'] }).length).toBeGreaterThan(0);
    const key = { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' };
    const inline = { ...ENTRY, jwksUri: undefined };
    expect(issuesOf({ ...inline, jwks: { keys: [{ ...key, d: 'd' }] } }).join()).toContain('public keys only');
    expect(issuesOf({ ...inline, jwks: { keys: Array(21).fill(key) } }).join()).toContain('at most 20');
  });

  it('refuses a policy that is not a function', () => {
    expect(issuesOf({ ...ENTRY, policy: ['tickets:read'] }).join()).toContain('policy must be a function');
    expect(issuesOf({ ...ENTRY, policy: () => undefined })).toEqual([]);
  });
});

describe('wagIssuerProblem', () => {
  it('accepts an origin-only issuer with or without its slash, compared as written', () => {
    expect(wagIssuerProblem('https://wip.example.com')).toBeUndefined();
    expect(wagIssuerProblem('https://wip.example.com/')).toBeUndefined();
    expect(wagIssuerProblem('https://xn--bcher-kva.example/')).toBeUndefined();
  });
});

describe('wag entry overlap', () => {
  const wag = (id: string, match?: { claim: string; value: string }) => ({
    profile: 'wag',
    id,
    issuer: 'https://wip.example.com',
    match,
  });

  it('refuses one entry without match and one with on the same issuer', () => {
    expect(wagEntryOverlap([wag('a'), wag('b', { claim: 'tenant', value: '1' })])).toContain('need a match');
  });

  it('accepts the same claim with different values', () => {
    expect(
      wagEntryOverlap([wag('a', { claim: 'tenant', value: '1' }), wag('b', { claim: 'tenant', value: '2' })]),
    ).toBeUndefined();
  });

  it('refuses different claims, and the same value twice', () => {
    expect(
      wagEntryOverlap([wag('a', { claim: 'tenant', value: '1' }), wag('b', { claim: 'workspace', value: '2' })]),
    ).toContain('same claim');
    expect(
      wagEntryOverlap([wag('a', { claim: 'tenant', value: '1' }), wag('b', { claim: 'tenant', value: '1' })]),
    ).toContain('distinct values');
  });

  it('accepts the same issuer under id-jag and wag', () => {
    expect(wagEntryOverlap([{ profile: 'id-jag', issuer: 'https://wip.example.com' }, wag('a')])).toBeUndefined();
  });

  it('refuses an id used by two entries of any profile', () => {
    const result = assertionGrantsConfigSchema.safeParse({
      issuers: [
        { profile: 'id-jag', id: 'acme', issuer: 'https://idp.example.com', jwksUri: 'https://idp.example.com/jwks' },
        ENTRY,
      ],
    });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain("id 'acme'");
  });
});

describe('auth.assertionGrants with wag entries', () => {
  const parse = (issuers: unknown[]) => assertionGrantsConfigSchema.safeParse({ issuers });
  const messages = (issuers: unknown[]) => JSON.stringify(parse(issuers).error?.issues ?? []);
  const shared = { ...ENTRY, discovery: true, jwksUri: undefined };

  it('takes a wag entry next to an id-jag entry on the same issuer', () => {
    const idJag = { profile: 'id-jag', issuer: ENTRY.issuer, tenants: ['acme'], jwksUri: ENTRY.jwksUri };
    expect(parse([idJag, ENTRY]).success).toBe(true);
  });

  it('refuses two wag entries on one issuer that match on different claims, or that one lacks a match', () => {
    const first = { ...shared, id: 'a', match: { claim: 'tenant', value: '1' } };
    expect(parse([first, { ...shared, id: 'b', match: { claim: 'tenant', value: '2' } }]).success).toBe(true);
    expect(messages([first, { ...shared, id: 'b', match: { claim: 'workspace', value: '2' } }])).toContain(
      'same claim',
    );
    expect(messages([first, { ...shared, id: 'b' }])).toContain('more than one wag entry');
  });

  it('refuses entries on one issuer with discovery and a jwksUri', () => {
    expect(
      messages([
        { ...shared, id: 'a', match: { claim: 'tenant', value: '1' } },
        { ...ENTRY, id: 'b', match: { claim: 'tenant', value: '2' } },
      ]),
    ).toContain('not their keys');
  });

  it('needs every id-jag entry to list tenants once a wag entry maps aud_tenant values', () => {
    const idJag = { profile: 'id-jag', issuer: 'https://idp.example.com', jwksUri: 'https://idp.example.com/jwks' };
    expect(messages([idJag, { ...ENTRY, audTenants: { 'acme-prod': 't1' } }])).toContain('lists none');
  });

  it('refuses a profile other than id-jag or wag', () => {
    expect(messages([{ ...ENTRY, profile: 'other' }])).toContain("'id-jag' or 'wag'");
  });
});

describe('auth.assertionGrants token endpoint options', () => {
  const parse = (options: Record<string, unknown>) =>
    assertionGrantsConfigSchema.safeParse({ issuers: [ENTRY], ...options });

  it('takes allowPerInstanceReplay, tenantClaim, genericErrors, errorUri and the per-IP limit', () => {
    expect(
      parse({
        allowPerInstanceReplay: true,
        tenantClaim: 'org',
        genericErrors: true,
        errorUri: 'https://docs.example.com/wag-errors',
        rateLimit: { perIp: { maxRequests: 100, windowMs: 60_000 } },
      }).success,
    ).toBe(true);
    expect(parse({ rateLimit: { perIp: false } }).success).toBe(true);
  });

  it('refuses an errorUri that is not http(s) or carries a fragment', () => {
    expect(parse({ errorUri: 'javascript:alert(1)' }).success).toBe(false);
    expect(parse({ errorUri: 'https://docs.example.com/wag#errors' }).success).toBe(false);
  });

  it('takes per-entry resources, apps, rateLimit and maxAgents', () => {
    expect(
      issuesOf({
        ...ENTRY,
        resources: ['https://mcp.example.com/mcp'],
        apps: ['chat'],
        rateLimit: { maxRequests: 60 },
        maxAgents: 5,
      }),
    ).toEqual([]);
  });

  it('refuses a resource with a fragment or another scheme, and maxAgents 0', () => {
    const problems = (fields: Record<string, unknown>) => wagEntryProblems({ ...ENTRY, ...fields } as never);
    expect(problems({ resources: ['https://mcp.example.com/#a'] }).length).toBeGreaterThan(0);
    expect(problems({ resources: ['ftp://mcp.example.com'] }).length).toBeGreaterThan(0);
    expect(issuesOf({ ...ENTRY, maxAgents: 0 }).length).toBeGreaterThan(0);
  });
});

describe('auth.assertionGrants.registry', () => {
  const admins = { roles: { any: ['registry-admin'] } };

  it('lets issuers be empty only with the registry', () => {
    expect(assertionGrantsConfigSchema.safeParse({ issuers: [], registry: { admins } }).success).toBe(true);
    const without = assertionGrantsConfigSchema.safeParse({ issuers: [] });
    expect(without.success).toBe(false);
    expect(JSON.stringify(without.error?.issues)).toContain('unless auth.assertionGrants.registry is set');
  });

  it('takes maxStalenessSeconds from 0 to 300, policy and scopesFor functions, and needs admins', () => {
    const parse = (registry: Record<string, unknown>) =>
      assertionGrantsConfigSchema.safeParse({ issuers: [], registry }).success;
    expect(parse({ admins, maxStalenessSeconds: 300, policy: () => undefined, scopesFor: () => [] })).toBe(true);
    expect(parse({ admins, maxStalenessSeconds: 301 })).toBe(false);
    expect(parse({ admins, maxStalenessSeconds: -1 })).toBe(false);
    expect(parse({ admins, policy: { allow: true } })).toBe(false);
    expect(parse({})).toBe(false);
  });

  it('keeps previousSecrets, a list of non-empty strings', () => {
    const previous = 'p'.repeat(40);
    const parsed = assertionGrantsConfigSchema.safeParse({
      issuers: [],
      registry: { admins, previousSecrets: [previous] },
    });
    expect(parsed.data?.registry?.previousSecrets).toEqual([previous]);
    const parse = (previousSecrets: unknown) =>
      assertionGrantsConfigSchema.safeParse({ issuers: [], registry: { admins, previousSecrets } }).success;
    expect(parse([''])).toBe(false);
    expect(parse(previous)).toBe(false);
  });
});
