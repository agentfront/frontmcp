import { buildAuthContext } from '../../context/frontmcp-auth-context.factory';
import { ID_JAG_ENTRY_CLAIM } from '../../id-jag/id-jag.constants';
import { decidingClaimsOf } from '../../utils/deciding-claims';
import { AuthoritiesContextBuilder, resolveTenant } from '../authorities.context';
import { AuthoritiesEngine } from '../authorities.engine';
import { AuthoritiesEvaluatorRegistry, AuthoritiesProfileRegistry } from '../authorities.registry';
import type { AuthoritiesPolicyMetadata } from '../authorities.types';

const engine = new AuthoritiesEngine(new AuthoritiesProfileRegistry(), new AuthoritiesEvaluatorRegistry());
const claimsOf = (email_verified?: unknown) => ({
  sub: 'user-1',
  email: 'dana@acme.example',
  ...(email_verified !== undefined && { email_verified }),
});
const claimsMapping = { userId: 'email', roles: 'email', tenantId: 'email' };

describe('decidingClaimsOf', () => {
  it('leaves out an email the claims mark as unverified, and nothing else', () => {
    for (const mark of [false, 'false']) {
      expect(decidingClaimsOf(claimsOf(mark))).toEqual({ sub: 'user-1', email_verified: mark });
    }
    for (const claims of [claimsOf(), claimsOf(true), claimsOf('true'), { sub: 'user-1', email_verified: false }]) {
      expect(decidingClaimsOf(claims)).toBe(claims);
    }
  });
});

describe('an email nobody verified', () => {
  it('is no user id, role or tenant of claimsMapping, and the caller keeps the subject of the token', () => {
    const builder = new AuthoritiesContextBuilder({ claimsMapping });
    expect(builder.build({ user: claimsOf(false) }).user).toMatchObject({
      sub: 'user-1',
      roles: [],
      unreadable: ['roles'],
      isEmailUnverified: true,
      tenantId: undefined,
    });
    for (const mark of [undefined, true]) {
      const { user } = builder.build({ user: claimsOf(mark) });
      expect(user).toMatchObject({ sub: 'dana@acme.example', tenantId: 'dana@acme.example' });
      expect(user).not.toHaveProperty('isEmailUnverified');
    }
  });

  it('is shown by the context of an entry, whose user id and roles are not read from it', () => {
    const context = buildAuthContext({ user: claimsOf(false) }, claimsMapping);
    expect(context.user).toMatchObject({ sub: 'user-1', email: 'dana@acme.example' });
    expect(context.claims['email']).toBe('dana@acme.example');
    expect(context.roles).toEqual([]);
  });

  it('leaves a condition on it undecided, and one on its mark decided', async () => {
    const { user, ...rest } = new AuthoritiesContextBuilder().build({ user: claimsOf(false) });
    const granted = async (policy: AuthoritiesPolicyMetadata) =>
      (await engine.evaluate(policy, { user, ...rest })).granted;
    const isNotAcme = {
      attributes: { conditions: [{ path: 'claims.email', op: 'neq' as const, value: 'a@b.example' }] },
    };
    expect(await granted(isNotAcme)).toBe(false);
    expect(await granted({ not: isNotAcme })).toBe(false);
    expect(await granted({ attributes: { match: { 'claims.email_verified': false } } })).toBe(true);

    const denial = await engine.evaluate(isNotAcme, { user, ...rest });
    expect(denial.deniedBy).toContain("'claims.email' could not be checked: nobody verified this email");
  });

  it('is what a claimsResolver says it is', () => {
    const claimsResolver = () => ({ roles: [], permissions: [], claims: claimsOf(false) });
    const { user } = new AuthoritiesContextBuilder({ claimsResolver }).build({ user: claimsOf(false) });
    expect(user.claims['email']).toBe('dana@acme.example');
  });

  it('names no tenant, but for the token of an assertion grant', () => {
    const ofDomain = ({ email }: Readonly<Record<string, unknown>>) =>
      typeof email === 'string' ? email.split('@')[1] : undefined;
    expect(resolveTenant(claimsOf(false), ofDomain)).toBeUndefined();
    expect(resolveTenant(claimsOf(false), 'email')).toBeUndefined();
    expect(resolveTenant(claimsOf(), ofDomain)).toBe('acme.example');
    const ofGrant = { ...claimsOf(false), [ID_JAG_ENTRY_CLAIM]: { iss: 'https://idp.example', entry: 'e1' } };
    expect(resolveTenant(ofGrant, ofDomain)).toBe('acme.example');
  });
});
