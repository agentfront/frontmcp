/**
 * `auth.tenant` (#1630): reading the tenant from a verified token, `this.auth.user.tenantId`, and `user.tenantId` for the
 * authorities. Without `auth.tenant` none of these change.
 */
import { buildAuthContext } from '../../context/frontmcp-auth-context.factory';
import { localAuthSchema } from '../../options/orchestrated.schema';
import { transparentAuthOptionsSchema } from '../../options/transparent.schema';
import { mayIssuerNameTenant } from '../../utils/issuer-tenants';
import { qualifiedSubject } from '../../utils/principal-identity';
import { AuthoritiesContextBuilder, idTextOf, resolveTenant, tenantOf, tokenTenantOf } from '../authorities.context';
import { evaluateAbac } from '../authorities.evaluator';

const acmeCaller = { user: { sub: 'alice', org: 'acme' }, extra: { tenant: 'acme' } };
const plainCaller = { user: { sub: 'alice', org: 'acme' } };

describe('resolveTenant', () => {
  it('reads a claim by name, dot path or namespaced name', () => {
    expect(resolveTenant({ org_id: 'acme' }, 'org_id')).toBe('acme');
    expect(resolveTenant({ org: { id: 'acme' } }, 'org.id')).toBe('acme');
    expect(resolveTenant({ 'https://example.com/tenant': 'acme' }, 'https://example.com/tenant')).toBe('acme');
  });

  it('reads a number as its digits, and nothing else that is not a string', () => {
    expect(resolveTenant({ org_id: 42 }, 'org_id')).toBe('42');
    expect(resolveTenant({ org_id: '' }, 'org_id')).toBeUndefined();
    expect(resolveTenant({ org_id: ['acme'] }, 'org_id')).toBeUndefined();
    expect(resolveTenant({}, 'org_id')).toBeUndefined();
  });

  it('asks a function of the claims', () => {
    expect(resolveTenant({ tid: 'acme' }, (claims) => `tenant-${claims['tid']}`)).toBe('tenant-acme');
    expect(resolveTenant({}, () => undefined)).toBeUndefined();
  });
});

describe('idTextOf', () => {
  it('is a string as it is, and a number as its text', () => {
    expect(['alice', '7', 7, 7n, 0, -1].map(idTextOf)).toEqual(['alice', '7', '7', '7', '0', '-1']);
  });

  it('is undefined for what is no id', () => {
    expect(['', NaN, Infinity, null, undefined, true, ['7'], {}].map(idTextOf)).toEqual(Array(8).fill(undefined));
  });
});

describe('tenantOf', () => {
  it('is the tenant session verification put on the auth info', () => {
    expect(tenantOf(acmeCaller)).toBe('acme');
    expect(tenantOf(plainCaller)).toBeUndefined();
    expect(tenantOf({ extra: { tenant: 7 } })).toBe('7');
    expect(tenantOf(undefined)).toBeUndefined();
  });
});

describe('this.auth.user.tenantId', () => {
  it("is the caller's tenant, and absent without auth.tenant", () => {
    expect(buildAuthContext(acmeCaller).user.tenantId).toBe('acme');
    expect(buildAuthContext(plainCaller).user).not.toHaveProperty('tenantId');
  });

  it('leaves a tenant an authorities pipe returns to the pipe', async () => {
    const context = await buildAuthContext(acmeCaller, undefined, [() => ({ tenant: 'from-pipe' }) as never]);

    expect((context as unknown as Record<string, unknown>)['tenant']).toBe('from-pipe');
    expect(context.user.tenantId).toBe('acme');
  });
});

describe('user.tenantId for the authorities', () => {
  it("is the caller's tenant without claimsMapping.tenantId, and a rule can match on it", () => {
    const context = new AuthoritiesContextBuilder().build(acmeCaller, { tenantId: 'acme' });

    expect(context.user.tenantId).toBe('acme');
    expect(evaluateAbac({ match: { 'user.tenantId': { fromInput: 'tenantId' } } }, context).granted).toBe(true);
  });

  it('is the claim claimsMapping.tenantId names when both are set', () => {
    const context = new AuthoritiesContextBuilder({ claimsMapping: { tenantId: 'org' } }).build({
      ...acmeCaller,
      user: { sub: 'alice', org: 'mapped' },
    });

    expect(context.user.tenantId).toBe('mapped');
  });

  it('is a number as its text, from a mapped claim and from the host alike', () => {
    const mapped = new AuthoritiesContextBuilder({ claimsMapping: { tenantId: 'org' } });
    const caller = { user: { sub: 'alice', org: 7 } };

    expect(mapped.build(caller).user.tenantId).toBe('7');
    expect(mapped.build({ user: { sub: 'alice', org: NaN }, extra: { tenant: 8 } }).user.tenantId).toBe('8');
    expect(evaluateAbac({ match: { 'user.tenantId': '7' } }, mapped.build(caller)).granted).toBe(true);
  });

  it('comes with a claimsResolver too, and is left out without a tenant', () => {
    const claimsResolver = () => ({ roles: [], permissions: [], claims: {} });

    expect(new AuthoritiesContextBuilder({ claimsResolver }).build(acmeCaller).user.tenantId).toBe('acme');
    expect(new AuthoritiesContextBuilder({ claimsResolver }).build(plainCaller).user).not.toHaveProperty('tenantId');
    expect(new AuthoritiesContextBuilder().build(plainCaller).user.tenantId).toBeUndefined();
  });
});

describe('auth.tenant in the options', () => {
  it('takes a claim name or a function, and keeps it', () => {
    const resolver = () => 'acme';
    const transparent = transparentAuthOptionsSchema.parse({
      mode: 'transparent',
      provider: 'https://idp.example',
      tenant: 'org_id',
    });
    const local = localAuthSchema.parse({ mode: 'local', tenant: resolver });

    expect(transparent.tenant).toBe('org_id');
    expect(local.tenant).toBe(resolver);
  });

  it('refuses anything else', () => {
    expect(
      transparentAuthOptionsSchema.safeParse({ mode: 'transparent', provider: 'https://idp.example', tenant: 1 })
        .success,
    ).toBe(false);
    expect(localAuthSchema.safeParse({ mode: 'local', tenant: '' }).success).toBe(false);
  });
});

describe('tokenTenantOf', () => {
  it('accepts every token without auth.tenantRequired, with the tenant auth.tenant reads', () => {
    expect(tokenTenantOf({ org: 'acme' }, { tenant: 'org' })).toEqual({ tenant: 'acme', accepted: true });
    expect(tokenTenantOf({}, { tenant: 'org' })).toEqual({ tenant: undefined, accepted: true });
    expect(tokenTenantOf({ org: 'acme' }, undefined)).toEqual({ tenant: undefined, accepted: true });
  });

  it('refuses a token that names no tenant under auth.tenantRequired', () => {
    expect(tokenTenantOf({ org: 'acme' }, { tenant: 'org', tenantRequired: true })).toEqual({
      tenant: 'acme',
      accepted: true,
    });
    expect(tokenTenantOf({ org: '' }, { tenant: 'org', tenantRequired: true }).accepted).toBe(false);
    expect(tokenTenantOf({ org: 'acme' }, { tenantRequired: true }).accepted).toBe(false);
  });
});

describe('a user whom another issuer named', () => {
  const PARTNER = 'https://partner.example';
  const partnerUser = { user: { sub: '1042', org: 'acme' }, extra: { principalIssuer: PARTNER } };
  const ownUser = { user: { sub: '1042', org: 'acme' } };

  it('is told apart by user.principalIssuer, and by user.sub when subjects are qualified', () => {
    const builder = new AuthoritiesContextBuilder();
    const qualifying = builder.forServer({ qualifiesSubjects: true });

    expect(builder.build(partnerUser).user).toMatchObject({ sub: '1042', subject: '1042', principalIssuer: PARTNER });
    expect(qualifying.build(partnerUser).user).toMatchObject({
      sub: qualifiedSubject('1042', { issuer: PARTNER }),
      subject: '1042',
    });
    expect(qualifying.build(ownUser).user).toMatchObject({ sub: '1042', subject: '1042' });
    expect(qualifying.build(ownUser).user.principalIssuer).toBeUndefined();
    expect(qualifying.build({}).user.sub).toBeUndefined();
  });

  it('has only the tenants auth.issuerTenants lists for the issuer', () => {
    const options = { tenant: 'org', issuerTenants: { [`${PARTNER}/`]: ['globex'] } };

    expect(tokenTenantOf({ org: 'globex' }, options, PARTNER)).toEqual({ tenant: 'globex', accepted: true });
    expect(tokenTenantOf({ org: 'acme' }, options, PARTNER)).toEqual({
      tenant: undefined,
      accepted: false,
      unlistedTenant: 'acme',
    });
    expect(tokenTenantOf({ org: 'acme' }, { ...options, tenantRequired: false }, PARTNER).accepted).toBe(true);
    expect(tokenTenantOf({ org: 'acme' }, options)).toEqual({ tenant: 'acme', accepted: true });
    expect(tokenTenantOf({ org: 'acme' }, { tenant: 'org' }, PARTNER)).toEqual({ tenant: 'acme', accepted: true });
  });

  it('has only those in user.tenantId of claimsMapping.tenantId too', () => {
    const issuerTenants = (issuer: string, tenant: string) => issuer === PARTNER && tenant === 'globex';
    const builder = new AuthoritiesContextBuilder({ claimsMapping: { tenantId: 'org' } }).forServer({
      mayIssuerNameTenant: (issuer, tenant) => mayIssuerNameTenant({ issuerTenants }, issuer, tenant),
    });
    const ofGlobex = { ...partnerUser, user: { sub: '1042', org: 'globex' } };

    expect(builder.build(partnerUser).user.tenantId).toBeUndefined();
    expect(builder.build(ofGlobex).user.tenantId).toBe('globex');
    expect(builder.build(ownUser).user.tenantId).toBe('acme');
  });
});
