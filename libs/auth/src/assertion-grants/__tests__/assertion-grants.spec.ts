import { resolve } from 'node:path';

import { build } from 'esbuild';

import {
  assertionGrantAudience,
  assertionGrantCacheKey,
  assertionGrantIdConflict,
  assertionGrantIssuerConflict,
  AssertionGrantIssuerNotPinnedError,
  assertionGrantKeySourceConflict,
  assertionGrantProfileUrns,
  assertionGrantsConfigProblem,
  assertionGrantSubjectConflict,
  assertionGrantTenantConflict,
  checkAssertionHeader,
  findAssertionGrantEntry,
  grantProfileOfType,
  isAssertionGrantAddressPinned,
  isAssertionGrantEntryId,
  isReservedPersonSubject,
  isWorkloadSubject,
  normalizeJwtType,
  reservedNamespaceOverlap,
  type AssertionGrantEntryFields,
} from '..';
import * as assertionGrants from '..';

const IDP = 'https://idp.example';
const KEYS_A = { keys: [{ kty: 'EC', crv: 'P-256', x: 'a', y: 'a' }] };
const KEYS_B = { keys: [{ kty: 'EC', crv: 'P-256', x: 'b', y: 'b' }] };

const idJag = (fields: Partial<AssertionGrantEntryFields> = {}): AssertionGrantEntryFields => ({
  profile: 'id-jag',
  issuer: IDP,
  jwks: KEYS_A,
  ...fields,
});
const wag = (fields: Partial<AssertionGrantEntryFields> = {}): AssertionGrantEntryFields => ({
  profile: 'wag',
  id: 'acme-agents',
  issuer: 'https://wip.example',
  jwksUri: 'https://wip.example/jwks',
  ...fields,
});

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const withHeader = (header: Record<string, unknown>) => `${encode(header)}.${encode({ iss: IDP })}.c2ln`;

describe('entry ids and subject namespaces', () => {
  it.each([
    ['acme-idp', true],
    ['a'.repeat(64), true],
    ['a'.repeat(65), false],
    ['Acme', false],
    ['acme_idp', false],
    ['', false],
  ])('takes %s as an entry id: %s', (id, valid) => {
    expect(isAssertionGrantEntryId(id)).toBe(valid);
  });

  it('names the reserved namespace a prefix overlaps, either way round', () => {
    expect(reservedNamespaceOverlap('cli')).toBe('client:');
    expect(reservedNamespaceOverlap('wag:x:')).toBe('wag:');
    expect(reservedNamespaceOverlap('a')).toBe('anon:');
    expect(reservedNamespaceOverlap('acme:')).toBeUndefined();
  });

  it('tells a workload subject by its wag: namespace', () => {
    expect(isWorkloadSubject('wag:acme:a1')).toBe(true);
    expect(isWorkloadSubject('acme:wag:a1')).toBe(false);
  });

  it('keeps wag: and client: subjects for workloads and clients', () => {
    expect(['wag:acme:a1', 'client:desk'].map(isReservedPersonSubject)).toEqual([true, true]);
    expect(['client', 'clients:desk', 'acme|client:desk'].map(isReservedPersonSubject)).toEqual([false, false, false]);
  });
});

describe('checks across entries', () => {
  it('refuses a prefix that overlaps a reserved namespace or another entry', () => {
    expect(assertionGrantSubjectConflict([idJag({ subjectPrefix: 'cli' })])).toMatch(/'client:'/);
    expect(assertionGrantSubjectConflict([idJag({ subjectPrefix: 'wag:x:' })])).toMatch(/'wag:'/);
    expect(
      assertionGrantSubjectConflict([
        idJag({ subjectPrefix: 'a:' }),
        idJag({ issuer: 'https://other.example', subjectPrefix: 'a:b:' }),
      ]),
    ).toMatch(/starts with another entry's 'a:'/);
    expect(assertionGrantSubjectConflict([idJag({ subjectPrefix: 'acme:' })])).toBeUndefined();
  });

  it('lets one id-jag entry go without a prefix, whatever entries of other profiles there are', () => {
    expect(assertionGrantSubjectConflict([idJag(), wag()])).toBeUndefined();
    expect(assertionGrantSubjectConflict([idJag(), idJag({ issuer: 'https://other.example' })])).toMatch(
      /each but one a subjectPrefix/,
    );
  });

  it('refuses two entries on one issuer with different key sources, in any profile', () => {
    expect(assertionGrantKeySourceConflict([idJag(), wag({ issuer: IDP })])).toMatch(/share issuer/);
    expect(assertionGrantKeySourceConflict([idJag(), wag({ issuer: IDP, jwksUri: undefined, jwks: KEYS_B })])).toMatch(
      /share issuer/,
    );
    const discovery = { jwks: undefined, jwksUri: undefined, discovery: true };
    expect(assertionGrantKeySourceConflict([idJag(), wag({ issuer: IDP, ...discovery })])).toMatch(/share issuer/);
    expect(
      assertionGrantKeySourceConflict([
        wag({ id: 'a', ...discovery, match: { claim: 'org', value: '1' } }),
        wag({ id: 'b', ...discovery, match: { claim: 'org', value: '2' } }),
      ]),
    ).toBeUndefined();
    const reordered = { keys: [{ y: 'a', x: 'a', crv: 'P-256', kty: 'EC' }] };
    expect(assertionGrantKeySourceConflict([idJag(), wag({ issuer: IDP, jwksUri: undefined, jwks: reordered })])).toBe(
      undefined,
    );
  });

  it('refuses two entries of one profile on one issuer, and two entries with one id', () => {
    expect(assertionGrantIssuerConflict([idJag(), idJag({ subjectPrefix: 'b:' })])).toMatch(/more than one id-jag/);
    expect(assertionGrantIssuerConflict([idJag(), wag({ issuer: IDP })])).toBeUndefined();
    expect(assertionGrantIdConflict([idJag({ id: 'x' }), wag({ id: 'x' })])).toMatch(/id 'x'/);
  });

  it('checks tenant overlap among id-jag entries, and asks id-jag entries to list tenants once a wag entry names one', () => {
    expect(assertionGrantTenantConflict([idJag({ tenants: ['acme'] }), wag({ tenant: 'acme' })])).toBeUndefined();
    expect(assertionGrantTenantConflict([idJag(), wag({ tenant: 'acme' })])).toMatch(/lists none/);
    expect(assertionGrantTenantConflict([idJag(), wag()])).toBeUndefined();
    expect(assertionGrantTenantConflict([wag({ tenant: 'acme' }), wag({ id: 'b', tenant: 'acme' })])).toBeUndefined();
    expect(
      assertionGrantTenantConflict([
        idJag({ tenants: ['acme'] }),
        idJag({ issuer: 'https://other.example', tenants: ['acme'] }),
      ]),
    ).toMatch(/tenant 'acme' is listed by both/);
  });

  it('lets id-jag entries name one tenant when each names the same organization', () => {
    const other = 'https://other.example';
    const conflictOf = (first: Partial<AssertionGrantEntryFields>, second: Partial<AssertionGrantEntryFields>) =>
      assertionGrantTenantConflict([idJag(first), idJag({ issuer: other, ...second })]);
    const acme = { tenant: 'acme', organization: 'acme-inc' };

    expect(conflictOf(acme, acme)).toBeUndefined();
    expect(conflictOf(acme, { audTenants: { w: 'acme' }, organization: 'acme-inc' })).toBeUndefined();
    expect(conflictOf(acme, { tenants: ['acme'], organization: 'acme-inc' })).toBeUndefined();
    const refused = /give both the same organization/;
    expect(conflictOf(acme, { tenant: 'acme' })).toMatch(refused);
    expect(conflictOf(acme, { tenant: 'acme', organization: 'globex' })).toMatch(refused);
    expect(conflictOf({ tenant: 'acme' }, { audTenants: { w: 'acme' } })).toMatch(refused);
  });

  it('counts tenant and audTenants of an id-jag entry as its own tenants beside a wag entry that names one', () => {
    const named = wag({ tenant: 'acme' });
    expect(assertionGrantTenantConflict([idJag({ tenant: 'acme' }), named])).toBeUndefined();
    expect(assertionGrantTenantConflict([idJag({ audTenants: { w: 'acme' } }), named])).toBeUndefined();
  });

  it('runs every check, and lists one profile URN per profile', () => {
    expect(assertionGrantsConfigProblem([idJag({ subjectPrefix: 'acme:', tenants: ['acme'] })])).toBeUndefined();
    expect(assertionGrantsConfigProblem([idJag({ subjectPrefix: 'cli' })])).toBeDefined();
    expect(assertionGrantProfileUrns([idJag(), idJag({ issuer: 'https://other.example' })])).toEqual([
      'urn:ietf:params:oauth:grant-profile:id-jag',
    ]);
  });
});

describe('header pre-check', () => {
  it('normalizes typ as RFC 7515 §4.1.9 does, and selects the profile from it alone', () => {
    expect(normalizeJwtType('OAUTH-ID-JAG+JWT')).toBe('application/oauth-id-jag+jwt');
    expect(normalizeJwtType('Application/OAuth-ID-JAG+JWT')).toBe('application/oauth-id-jag+jwt');
    expect(grantProfileOfType('oauth-id-jag+jwt')).toBe('id-jag');
    expect(grantProfileOfType('application/oauth-id-jag+jwt')).toBe('id-jag');
    expect(grantProfileOfType('OAUTH-WAG+JWT')).toBe('wag');
    expect(grantProfileOfType('application/oauth-wag+jwt')).toBe('wag');
    expect(grantProfileOfType('JWT')).toBeUndefined();
    expect(grantProfileOfType('constructor')).toBeUndefined();
    expect(grantProfileOfType(undefined)).toBeUndefined();
  });

  it.each([
    ['no typ', { alg: 'ES256' }, 'untyped'],
    ['typ JWT', { alg: 'ES256', typ: 'JWT' }, 'untyped'],
    ['alg none', { alg: 'none', typ: 'oauth-id-jag+jwt' }, 'unsupported_algorithm'],
    ['alg HS256', { alg: 'HS256', typ: 'oauth-id-jag+jwt' }, 'unsupported_algorithm'],
    ['crit', { alg: 'ES256', typ: 'oauth-id-jag+jwt', crit: ['exp'] }, 'unsupported_header'],
    ['b64', { alg: 'ES256', typ: 'oauth-id-jag+jwt', b64: false, crit: ['b64'] }, 'unsupported_header'],
    ['jku', { alg: 'ES256', typ: 'oauth-id-jag+jwt', jku: 'https://keys.example' }, 'unsupported_header'],
    ['jwk', { alg: 'ES256', typ: 'oauth-id-jag+jwt', jwk: KEYS_A.keys[0] }, 'unsupported_header'],
    ['x5u', { alg: 'ES256', typ: 'oauth-id-jag+jwt', x5u: 'https://certs.example' }, 'unsupported_header'],
    ['a nested JWT', { alg: 'ES256', typ: 'oauth-id-jag+jwt', cty: 'JWT' }, 'unsupported_header'],
  ])('refuses %s', async (_case, header, refusal) => {
    expect(await checkAssertionHeader(withHeader(header))).toEqual({ refusal });
  });

  it('refuses a 5-part JWE, an assertion over 16,384 characters and one that is not a JWT', async () => {
    const jwe = `${encode({ alg: 'RSA-OAEP', enc: 'A256GCM', typ: 'oauth-id-jag+jwt' })}.a.b.c.d`;
    expect(await checkAssertionHeader(jwe)).toEqual({ refusal: 'malformed' });
    const large = `${encode({ alg: 'ES256', typ: 'oauth-id-jag+jwt' })}.${'a'.repeat(16_384)}.c2ln`;
    expect(await checkAssertionHeader(large)).toEqual({ refusal: 'malformed' });
    expect(await checkAssertionHeader('not.a.jwt')).toEqual({ refusal: 'malformed' });
  });

  it('accepts a typed, asymmetric header', async () => {
    expect(await checkAssertionHeader(withHeader({ alg: 'ES256', typ: 'OAUTH-ID-JAG+JWT', kid: 'k' }))).toEqual({
      header: { profile: 'id-jag', typ: 'application/oauth-id-jag+jwt', alg: 'ES256' },
    });
  });
});

describe('entry lookup and cache keys', () => {
  const shared = [idJag({ subjectPrefix: 'acme:' }), wag({ issuer: IDP, jwks: KEYS_B, jwksUri: undefined })];

  it('finds an entry by profile and iss, so one issuer under two profiles reaches each entry by its own profile', () => {
    expect(findAssertionGrantEntry(shared, 'id-jag', { iss: IDP })).toEqual({ entry: shared[0], position: 0 });
    expect(findAssertionGrantEntry(shared, 'wag', { iss: IDP })).toEqual({ entry: shared[1], position: 1 });
    expect(findAssertionGrantEntry(shared, 'id-jag', { iss: `${IDP}/` })).toEqual({ refusal: 'untrusted_issuer' });
    expect(findAssertionGrantEntry(shared, 'id-jag', { iss: 1 })).toEqual({ refusal: 'untrusted_issuer' });
  });

  it('applies the match rule it is given, and refuses an assertion two entries take', () => {
    const entries = [wag({ id: 'a', match: 'a' }), wag({ id: 'b', match: 'b' })];
    const byTenant = (entry: AssertionGrantEntryFields, claims: Readonly<Record<string, unknown>>) =>
      claims['tenant'] === entry.match;
    const iss = 'https://wip.example';

    expect(findAssertionGrantEntry(entries, 'wag', { iss, tenant: 'b' }, byTenant)).toEqual({
      entry: entries[1],
      position: 1,
    });
    expect(findAssertionGrantEntry(entries, 'wag', { iss })).toEqual({ refusal: 'ambiguous_entry' });
  });

  it('keys caches by entry id, version and key source, never by issuer alone', () => {
    const [first, second] = shared;
    expect(assertionGrantCacheKey(first, 0)).not.toBe(assertionGrantCacheKey(second, 1));
    expect(assertionGrantCacheKey(first, 0)).toContain('~id-jag#0');
    expect(assertionGrantCacheKey(second, 1)).toContain('acme-agents');
    expect(assertionGrantCacheKey({ ...second, version: 2 }, 1)).not.toBe(assertionGrantCacheKey(second, 1));
    expect(assertionGrantCacheKey({ ...first, jwks: KEYS_B }, 0)).not.toBe(assertionGrantCacheKey(first, 0));
  });
});

describe('issuer pin', () => {
  const unpinned = {
    issuerPinned: false,
    allowedHosts: undefined,
    issuer: 'https://mcp.example.com',
    production: true,
  };

  it('starts with a pinned issuer or allowed hosts, or a loopback issuer outside production', () => {
    expect(isAssertionGrantAddressPinned(unpinned)).toBe(false);
    expect(isAssertionGrantAddressPinned({ ...unpinned, allowedHosts: [] })).toBe(false);
    expect(isAssertionGrantAddressPinned({ ...unpinned, issuerPinned: true })).toBe(true);
    expect(isAssertionGrantAddressPinned({ ...unpinned, allowedHosts: ['mcp.example.com'] })).toBe(true);
    expect(isAssertionGrantAddressPinned({ ...unpinned, issuer: 'http://localhost:3000' })).toBe(false);
    expect(isAssertionGrantAddressPinned({ ...unpinned, issuer: 'http://localhost:3000', production: false })).toBe(
      true,
    );
    expect(isAssertionGrantAddressPinned({ ...unpinned, production: false })).toBe(false);
  });

  it('takes the pinned issuer, a listed Host, or loopback outside production as the one audience', () => {
    const request = {
      issuerPinned: false,
      requestIssuer: 'https://other.example',
      allowedHosts: undefined,
      requestHostListed: false,
      production: true,
    };
    expect(assertionGrantAudience({ ...request, issuerPinned: true, requestIssuer: 'https://mcp.example.com' })).toBe(
      'https://mcp.example.com',
    );
    expect(assertionGrantAudience({ ...request, allowedHosts: ['other.example'], requestHostListed: true })).toBe(
      'https://other.example',
    );
    expect(assertionGrantAudience({ ...request, allowedHosts: ['mcp.example.com'] })).toBeUndefined();
    expect(assertionGrantAudience(request)).toBeUndefined();
    const loopback = { ...request, requestIssuer: 'http://localhost:3000' };
    expect(assertionGrantAudience({ ...loopback, production: false })).toBe('http://localhost:3000');
    expect(assertionGrantAudience(loopback)).toBeUndefined();
  });

  it('names FRONTMCP_PUBLIC_URL in its startup error', () => {
    expect(new AssertionGrantIssuerNotPinnedError().message).toContain('FRONTMCP_PUBLIC_URL');
  });
});

describe('@frontmcp/auth/schemas', () => {
  it('does not import the verifiers, the WAG fetcher, the header check or the lookup', async () => {
    const { metafile } = await build({
      entryPoints: [resolve(__dirname, '../../schemas.ts')],
      bundle: true,
      packages: 'external',
      platform: 'node',
      write: false,
      metafile: true,
      logLevel: 'silent',
    });
    const loaded = Object.keys(metafile.inputs);

    expect(loaded.some((file) => file.endsWith('id-jag/id-jag.config.ts'))).toBe(true);
    expect(loaded.some((file) => file.endsWith('wag/wag.config.ts'))).toBe(true);
    expect(
      loaded.filter((file) =>
        /id-jag\/id-jag(\.client)?\.ts$|assertion-grants\.(header|lookup)\.ts$|wag\.(verifier|keys|fetcher|claims|policy)\.ts$/.test(
          file,
        ),
      ),
    ).toEqual([]);
  });
});

describe('the ES module build of @frontmcp/auth', () => {
  const workspaceRoot = resolve(__dirname, '../../../../..');

  it('lists every assertion-grants name among its exports', async () => {
    const startedIn = process.cwd();
    process.chdir(workspaceRoot);
    try {
      const { schemasSubpath } = require(resolve(workspaceRoot, 'libs/auth/esbuild.schemas-subpath.js'));
      const { metafile } = await build({
        entryPoints: [resolve(__dirname, '../../index.ts')],
        bundle: true,
        packages: 'external',
        format: 'esm',
        platform: 'node',
        outdir: 'esm-exports-check',
        write: false,
        metafile: true,
        logLevel: 'silent',
        tsconfig: resolve(workspaceRoot, 'libs/auth/tsconfig.lib.json'),
        plugins: [schemasSubpath],
      });
      const exported = Object.values(metafile.outputs).flatMap((output) => output.exports);

      expect(Object.keys(assertionGrants).filter((name) => !exported.includes(name))).toEqual([]);
    } finally {
      process.chdir(startedIn);
    }
  });
});
