import { AuthoritiesContextBuilder, isAnonymousSubject, resolveAuthUser, resolveDotPath } from '../authorities.context';
import { evaluateAbac } from '../authorities.evaluator';
import type { RelationshipResolver } from '../authorities.types';

describe('resolveDotPath', () => {
  it('should resolve a simple key', () => {
    expect(resolveDotPath({ name: 'Alice' }, 'name')).toBe('Alice');
  });

  it('should resolve a nested path', () => {
    expect(resolveDotPath({ a: { b: { c: 42 } } }, 'a.b.c')).toBe(42);
  });

  it('should return undefined for missing path', () => {
    expect(resolveDotPath({ a: 1 }, 'a.b')).toBeUndefined();
  });

  it('should return undefined for null intermediate', () => {
    expect(resolveDotPath({ a: null }, 'a.b')).toBeUndefined();
  });

  it('should handle array values', () => {
    expect(resolveDotPath({ roles: ['admin', 'user'] }, 'roles')).toEqual(['admin', 'user']);
  });
});

describe('resolveAuthUser', () => {
  it('prefers the top-level user', () => {
    expect(resolveAuthUser({ user: { sub: 'top' }, extra: { user: { sub: 'extra' } } })).toEqual({ sub: 'top' });
  });

  it('falls back to extra.user', () => {
    expect(resolveAuthUser({ extra: { user: { sub: 'extra' } } })).toEqual({ sub: 'extra' });
  });

  it('returns an empty user when neither is an object', () => {
    expect(resolveAuthUser({ extra: { user: 'not-a-user' } })).toEqual({});
    expect(resolveAuthUser(undefined)).toEqual({});
  });
});

describe('isAnonymousSubject', () => {
  it.each([undefined, '', 'anon:5b2f8c1e', 12345])('treats %p as anonymous', (sub) => {
    expect(isAnonymousSubject(sub)).toBe(true);
  });

  it('treats a real subject as signed in', () => {
    expect(isAnonymousSubject('user-123')).toBe(false);
  });
});

describe('AuthoritiesContextBuilder', () => {
  describe('default (no claimsMapping)', () => {
    it('should extract roles from user.roles', () => {
      const builder = new AuthoritiesContextBuilder();
      const ctx = builder.build({ user: { sub: 'u1', roles: ['admin', 'user'] } });
      expect(ctx.user.roles).toEqual(['admin', 'user']);
      expect(ctx.user.sub).toBe('u1');
    });

    it('should extract permissions from user.permissions', () => {
      const builder = new AuthoritiesContextBuilder();
      const ctx = builder.build({ user: { sub: 'u1', permissions: ['read', 'write'] } });
      expect(ctx.user.permissions).toEqual(['read', 'write']);
    });

    it('should handle missing user gracefully, with no subject', () => {
      const builder = new AuthoritiesContextBuilder();
      const ctx = builder.build({});
      expect(ctx.user.sub).toBeUndefined();
      expect(ctx.user.roles).toEqual([]);
      expect(ctx.user.permissions).toEqual([]);
    });

    it('should pass input and env through', () => {
      const builder = new AuthoritiesContextBuilder();
      const ctx = builder.build({}, { siteId: 'site-1' }, { NODE_ENV: 'test' });
      expect(ctx.input).toEqual({ siteId: 'site-1' });
      expect(ctx.env).toEqual({ NODE_ENV: 'test' });
    });

    it("fills env.* from the runtime's environment variables when the caller passes none (#766)", () => {
      process.env['AUTHORITIES_SPEC_REGION'] = 'eu';
      try {
        const ctx = new AuthoritiesContextBuilder().build({ user: { sub: 'u1' } });

        expect(ctx.env['AUTHORITIES_SPEC_REGION']).toBe('eu');
        expect(evaluateAbac({ match: { 'env.AUTHORITIES_SPEC_REGION': 'eu' } }, ctx).granted).toBe(true);
        expect(evaluateAbac({ match: { 'env.AUTHORITIES_SPEC_REGION': 'us' } }, ctx).granted).toBe(false);
      } finally {
        delete process.env['AUTHORITIES_SPEC_REGION'];
      }
    });
  });

  describe('with claimsMapping', () => {
    it('should extract roles via dot-path (Keycloak style)', () => {
      const builder = new AuthoritiesContextBuilder({
        claimsMapping: { roles: 'realm_access.roles' },
      });
      const ctx = builder.build({
        user: { sub: 'u1', realm_access: { roles: ['admin', 'user'] } },
      });
      expect(ctx.user.roles).toEqual(['admin', 'user']);
    });

    it('should extract permissions via dot-path', () => {
      const builder = new AuthoritiesContextBuilder({
        claimsMapping: { permissions: 'scope' },
      });
      const ctx = builder.build({ user: { sub: 'u1', scope: 'read write delete' } });
      expect(ctx.user.permissions).toEqual(['read', 'write', 'delete']);
    });

    it('should handle Auth0 namespaced claims', () => {
      const builder = new AuthoritiesContextBuilder({
        claimsMapping: { roles: 'https://myapp.com/roles' },
      });
      const ctx = builder.build({
        user: { sub: 'u1', 'https://myapp.com/roles': ['admin'] },
      });
      expect(ctx.user.roles).toEqual(['admin']);
    });

    it('should handle Cognito groups', () => {
      const builder = new AuthoritiesContextBuilder({
        claimsMapping: { roles: 'cognito:groups' },
      });
      const ctx = builder.build({
        user: { sub: 'u1', 'cognito:groups': ['Admins', 'Users'] },
      });
      expect(ctx.user.roles).toEqual(['Admins', 'Users']);
    });

    it('should handle Okta groups/scp', () => {
      const builder = new AuthoritiesContextBuilder({
        claimsMapping: { roles: 'groups', permissions: 'scp' },
      });
      const ctx = builder.build({
        user: { sub: 'u1', groups: ['Everyone', 'Admins'], scp: ['openid', 'profile'] },
      });
      expect(ctx.user.roles).toEqual(['Everyone', 'Admins']);
      expect(ctx.user.permissions).toEqual(['openid', 'profile']);
    });

    it('should handle Frontegg claims', () => {
      const builder = new AuthoritiesContextBuilder({
        claimsMapping: { roles: 'roles', permissions: 'permissions', tenantId: 'tenantId' },
      });
      const ctx = builder.build({
        user: { sub: 'u1', roles: ['Admin'], permissions: ['fe.read', 'fe.write'], tenantId: 'tenant-1' },
      });
      expect(ctx.user.roles).toEqual(['Admin']);
      expect(ctx.user.permissions).toEqual(['fe.read', 'fe.write']);
      expect(ctx.user.claims['tenantId']).toBe('tenant-1');
      expect(ctx.user.tenantId).toBe('tenant-1');
    });

    it('resolves tenantId from a dot path, for user.tenantId in rules', () => {
      const builder = new AuthoritiesContextBuilder({ claimsMapping: { tenantId: 'org.id' } });
      const ctx = builder.build({ user: { sub: 'u1', org: { id: 'acme' } } }, { tenantId: 'acme' });

      expect(ctx.user.tenantId).toBe('acme');
      expect(evaluateAbac({ match: { 'user.tenantId': 'acme' } }, ctx).granted).toBe(true);
      expect(evaluateAbac({ match: { 'user.tenantId': 'globex' } }, ctx).granted).toBe(false);
      expect(
        evaluateAbac({ conditions: [{ path: 'user.tenantId', op: 'eq', value: { fromInput: 'tenantId' } }] }, ctx)
          .granted,
      ).toBe(true);
    });

    it('resolves tenantId from authorization claims', () => {
      const builder = new AuthoritiesContextBuilder({ claimsMapping: { tenantId: 'org_id' } });
      const ctx = builder.build({ user: { sub: 'u1' }, extra: { authorization: { claims: { org_id: 'org-42' } } } });
      expect(ctx.user.tenantId).toBe('org-42');
    });

    it.each([
      ['a missing claim', { sub: 'u1' }],
      ['an empty string', { sub: 'u1', org_id: '' }],
      ['a value that is not a string', { sub: 'u1', org_id: { id: 'acme' } }],
    ])('leaves tenantId undefined for %s', (_label, user) => {
      const builder = new AuthoritiesContextBuilder({ claimsMapping: { tenantId: 'org_id' } });
      expect(builder.build({ user }).user.tenantId).toBeUndefined();
    });

    it('leaves tenantId undefined without a tenantId mapping', () => {
      const builder = new AuthoritiesContextBuilder({ claimsMapping: { roles: 'roles' } });
      expect(builder.build({ user: { sub: 'u1', tenantId: 'acme' } }).user.tenantId).toBeUndefined();
    });

    it('should resolve userId from custom path', () => {
      const builder = new AuthoritiesContextBuilder({
        claimsMapping: { userId: 'user_id' },
      });
      const ctx = builder.build({
        user: { sub: 'fallback', user_id: 'custom-uid' },
      });
      expect(ctx.user.sub).toBe('custom-uid');
    });

    it('should return empty arrays when mapped path is missing', () => {
      const builder = new AuthoritiesContextBuilder({
        claimsMapping: { roles: 'nonexistent.path' },
      });
      const ctx = builder.build({ user: { sub: 'u1' } });
      expect(ctx.user.roles).toEqual([]);
    });
  });

  describe('with claimsResolver', () => {
    it('should use custom claimsResolver when provided', () => {
      const builder = new AuthoritiesContextBuilder({
        claimsResolver: (authInfo) => ({
          roles: ['custom-role'],
          permissions: ['custom-perm'],
          claims: { custom: true, ...(authInfo?.user ?? {}) },
        }),
      });
      const ctx = builder.build({ user: { sub: 'u1' } });
      expect(ctx.user.roles).toEqual(['custom-role']);
      expect(ctx.user.permissions).toEqual(['custom-perm']);
      expect(ctx.user.claims['custom']).toBe(true);
    });

    it('should prefer claimsResolver over claimsMapping', () => {
      const builder = new AuthoritiesContextBuilder({
        claimsMapping: { roles: 'realm_access.roles' },
        claimsResolver: () => ({
          roles: ['resolver-wins'],
          permissions: [],
          claims: {},
        }),
      });
      const ctx = builder.build({ user: { sub: 'u1', realm_access: { roles: ['mapping'] } } });
      expect(ctx.user.roles).toEqual(['resolver-wins']);
    });
  });

  describe('the actor of a token', () => {
    const act = {
      sub: 'agent-1',
      iss: 'https://agents.example',
      act: { sub: 'agent-0', iss: 'https://agents.example' },
    };
    const claimsOf = (claims: Record<string, unknown>) =>
      new AuthoritiesContextBuilder().build({ user: { sub: 'u1' }, extra: { authorization: { claims } } }).user.claims;

    it('is the current one alone for the rules of an ID-JAG', () => {
      const claims = claimsOf({ act, id_jag: { iss: 'https://acme.idp.example', entry: 'key' } });
      expect(claims['act']).toEqual({ sub: 'agent-1', iss: 'https://agents.example' });
    });

    it('is as the token has it for any other token', () => {
      expect(claimsOf({ act })['act']).toEqual(act);
      expect(claimsOf({ act: 'agent-1', id_jag: {} })['act']).toBe('agent-1');
    });
  });

  describe('a user another issuer named', () => {
    const PARTNER = 'https://partner.example.com';
    const caller = { user: { sub: '1042', org: 'globex' }, extra: { principalIssuer: PARTNER } };

    it('is the subject alone when no other issuer named the user', () => {
      const { user } = new AuthoritiesContextBuilder().build({ user: { sub: '1042' } });

      expect(user.sub).toBe('1042');
      expect(user.subject).toBe('1042');
      expect(user).not.toHaveProperty('principalIssuer');
    });

    it('asks mayIssuerNameTenant about the tenant claimsMapping.tenantId names', () => {
      const mayIssuerNameTenant = jest.fn(
        (_issuer: string, tenant: string, { sub }: Record<string, unknown>) => tenant === 'globex' && sub === '1042',
      );
      const builder = new AuthoritiesContextBuilder({ claimsMapping: { tenantId: 'org' }, mayIssuerNameTenant });

      expect(builder.build(caller).user.tenantId).toBe('globex');
      expect(mayIssuerNameTenant).toHaveBeenCalledWith(PARTNER, 'globex', expect.objectContaining({ sub: '1042' }));
      expect(builder.unlistedTenantOf(caller)).toBeUndefined();
    });

    it('tells a caller whose issuer may not name the tenant from one whose token names none', () => {
      const claimsMapping = { tenantId: 'org' };
      const builder = new AuthoritiesContextBuilder({ claimsMapping, mayIssuerNameTenant: () => false });
      const listing = new AuthoritiesContextBuilder({ claimsMapping, mayIssuerNameTenant: () => true });
      const resolving = new AuthoritiesContextBuilder({
        claimsMapping,
        claimsResolver: () => ({ roles: [], permissions: [], claims: {} }),
      });

      expect(builder.unlistedTenantOf(caller)).toBe('globex');
      expect(builder.unlistedTenantOf({ ...caller, user: { sub: '1042' } })).toBeUndefined();
      expect(builder.unlistedTenantOf({ user: caller.user })).toBeUndefined();
      expect(listing.unlistedTenantOf(caller)).toBeUndefined();
      // The tenant is not read from claimsMapping there
      expect(resolving.unlistedTenantOf(caller)).toBeUndefined();
    });
  });

  describe('the principal', () => {
    const builder = new AuthoritiesContextBuilder();
    const peopleOnly = { match: { 'user.principal': 'person' } };

    it('is user.principal: a person, a machine or anonymous, as the claims name it', () => {
      expect(
        [
          { user: { sub: 'user-1', azp: 'desk-app' } },
          { user: { sub: 'billing-service', client_id: 'billing-service' } },
          { user: { sub: 'svc@clients' }, extra: { authorization: { claims: { gty: 'client-credentials' } } } },
          { user: { sub: 'anon:guest' } },
          {},
        ].map((authInfo) => builder.build(authInfo).user.principal),
      ).toEqual(['person', 'machine', 'machine', 'anonymous', 'anonymous']);
    });

    it('is the kind session verification resolved, when the request carries one', () => {
      const ctx = builder.build({
        user: { sub: 'f81d4fae', azp: 'sync-service' },
        extra: { principal: { kind: 'machine', sub: 'f81d4fae' } },
      });

      expect(ctx.user.principal).toBe('machine');
    });

    it('is anonymous when session verification resolved an anonymous principal, so a people-only rule denies', () => {
      const ctx = builder.build({
        user: { sub: 'guest-7', azp: 'desk-app' },
        extra: { principal: { kind: 'anonymous', sub: 'guest-7' } },
      });

      expect(ctx.user.principal).toBe('anonymous');
      expect(evaluateAbac(peopleOnly, ctx).granted).toBe(false);
    });

    it('follows the subject claimsMapping.userId resolves, and keeps an anonymous subject anonymous', () => {
      const mapped = new AuthoritiesContextBuilder({ claimsMapping: { userId: 'uid' } });
      const person = mapped.build({ user: { uid: 'user-1' } });
      const anonymous = mapped.build({ user: { sub: 'anon:guest', uid: 'user-1' } });

      expect([person.user.sub, person.user.principal]).toEqual(['user-1', 'person']);
      expect(evaluateAbac(peopleOnly, person).granted).toBe(true);
      expect([anonymous.user.sub, anonymous.user.principal]).toEqual([undefined, 'anonymous']);
      expect(mapped.build({ user: { uid: 'svc', client_id: 'svc' } }).user.principal).toBe('machine');
    });

    it('is set with a claimsResolver too', () => {
      const resolving = new AuthoritiesContextBuilder({
        claimsResolver: () => ({ roles: [], permissions: [], claims: {} }),
      });

      expect(resolving.build({ user: { sub: 'svc', client_id: 'svc' } }).user.principal).toBe('machine');
    });

    it('is detected from the authorization claims with a claimsResolver too, as without one', () => {
      const resolving = new AuthoritiesContextBuilder({
        claimsResolver: () => ({ roles: [], permissions: [], claims: {} }),
      });
      const clientToken = {
        user: { sub: 'svc@clients' },
        extra: { authorization: { claims: { gty: 'client-credentials' } } },
      };

      expect(resolving.build(clientToken).user.principal).toBe('machine');
      expect(builder.build(clientToken).user.principal).toBe('machine');
    });

    it("lets a rule allow people only with match: { 'user.principal': 'person' }", () => {
      const person = evaluateAbac(peopleOnly, builder.build({ user: { sub: 'user-1' } }));
      const machine = evaluateAbac(peopleOnly, builder.build({ user: { sub: 'svc', client_id: 'svc' } }));

      expect(person.granted).toBe(true);
      expect(machine).toMatchObject({
        granted: false,
        deniedBy: "attributes.match: 'user.principal' expected 'person' but got 'machine'",
      });
    });
  });

  describe('with relationshipResolver', () => {
    it('should use provided resolver', () => {
      const mockResolver: RelationshipResolver = {
        check: async () => true,
      };
      const builder = new AuthoritiesContextBuilder({ relationshipResolver: mockResolver });
      const ctx = builder.build({});
      expect(ctx.relationships).toBe(mockResolver);
    });

    it('should default to noop resolver (always returns false)', async () => {
      const builder = new AuthoritiesContextBuilder();
      const ctx = builder.build({});
      const result = await ctx.relationships.check('member', 'site', 'site-1', 'user-1', ctx);
      expect(result).toBe(false);
    });
  });

  describe('authorization from extra', () => {
    it('should merge claims from authorization.claims', () => {
      const builder = new AuthoritiesContextBuilder();
      const ctx = builder.build({
        user: { sub: 'u1' },
        extra: {
          authorization: {
            claims: { org_id: 'org-42', plan: 'enterprise' },
          },
        },
      });
      expect(ctx.user.claims['org_id']).toBe('org-42');
      expect(ctx.user.claims['plan']).toBe('enterprise');
    });
  });
});
