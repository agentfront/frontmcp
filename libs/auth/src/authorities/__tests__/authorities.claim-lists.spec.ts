import { AuthoritiesContextBuilder, type AuthoritiesContextBuilderOptions } from '../authorities.context';
import { AuthoritiesEngine } from '../authorities.engine';
import { AuthoritiesEvaluatorRegistry, AuthoritiesProfileRegistry } from '../authorities.registry';
import type { AuthoritiesPolicyMetadata } from '../authorities.types';

/** The roles and permissions of a caller: a claim is a list of texts, a text of names, or absent; a resolver gives a list. */

const engine = new AuthoritiesEngine(new AuthoritiesProfileRegistry(), new AuthoritiesEvaluatorRegistry());

type Field = 'roles' | 'permissions';

interface Source {
  label: string;
  options: AuthoritiesContextBuilderOptions;
  claims: (field: Field, value: unknown) => Record<string, unknown>;
  /** Whether a text gives names there. */
  takesText: boolean;
}

const sources: Source[] = [
  { label: 'the claim of that name', options: {}, claims: (field, value) => ({ [field]: value }), takesText: true },
  {
    label: 'a mapped claim',
    options: { claimsMapping: { roles: 'realm.roles', permissions: 'realm.permissions' } },
    claims: (field, value) => ({ realm: { [field]: value } }),
    takesText: true,
  },
  {
    label: 'a claimsResolver',
    options: {
      claimsResolver: ({ user = {} }) => ({ roles: user.roles ?? [], permissions: user.permissions ?? [], claims: {} }),
    },
    claims: (field, value) => ({ [field]: value }),
    takesText: false,
  },
];

describe.each(sources)('from $label', ({ options, claims, takesText }) => {
  const builder = new AuthoritiesContextBuilder(options);

  describe.each<Field>(['roles', 'permissions'])('%s', (field) => {
    const contextOf = (value: unknown) => builder.build({ user: { sub: 'user-1', ...claims(field, value) } });
    const evaluate = (rule: AuthoritiesPolicyMetadata, value: unknown) => engine.evaluate(rule, contextOf(value));
    const without = (name: string): AuthoritiesPolicyMetadata => ({ not: { [field]: { any: [name] } } });

    it.each<[unknown, string[]]>([
      [
        ['staff', 'editor'],
        ['staff', 'editor'],
      ],
      ...(takesText
        ? ([
            ['staff editor', ['staff', 'editor']],
            ['', []],
          ] satisfies Array<[unknown, string[]]>)
        : []),
      [[], []],
      [undefined, []],
      [null, []],
    ])('%j are the names %j', (value, names) => {
      expect(contextOf(value).user[field]).toEqual(names);
      expect(contextOf(value).user.unreadable).toBeUndefined();
    });

    it('admit a caller who has none to a rule for everyone without a name', async () => {
      for (const none of [undefined, null, [], ...(takesText ? [''] : [])]) {
        expect((await evaluate(without('suspended'), none)).granted).toBe(true);
        expect((await evaluate({ [field]: { any: ['staff'] } }, none)).granted).toBe(false);
      }
      expect((await evaluate(without('suspended'), ['suspended'])).granted).toBe(false);
    });

    it.each<[unknown]>([
      ...(takesText ? [] : ([['staff editor'], ['staff'], ['']] satisfies Array<[unknown]>)),
      [{ staff: true }],
      [7],
      [true],
      [[{ name: 'staff' }]],
      [['staff', { name: 'editor' }]],
      [['staff', null]],
    ])('%j leave every rule on them undecided', async (value) => {
      const rules: AuthoritiesPolicyMetadata[] = [
        { [field]: { any: ['staff'] } },
        { [field]: { all: ['staff'] } },
        { attributes: { conditions: [{ path: `user.${field}`, op: 'contains', value: 'staff' }] } },
        { attributes: { conditions: [{ path: `user.${field}`, op: 'exists', value: true }] } },
      ];

      expect(contextOf(value).user.unreadable).toEqual([field]);
      for (const rule of rules) {
        for (const policy of [rule, { not: rule }]) {
          expect(await evaluate(policy, value)).toMatchObject({
            granted: false,
            unresolved: true,
            deniedBy: expect.stringContaining(
              `could not be checked: what gives the ${field} can't be read as a list of names`,
            ),
          });
        }
      }
      const other = field === 'roles' ? 'permissions' : 'roles';
      expect((await evaluate({ not: { [other]: { any: ['staff'] } } }, value)).granted).toBe(true);
    });
  });
});

describe('a mapped claim', () => {
  const builder = new AuthoritiesContextBuilder({ claimsMapping: { roles: 'realm.roles' } });
  const unreadableOf = (realm: unknown) => builder.build({ user: { sub: 'user-1', realm } }).user.unreadable;

  it('is absent when what holds it is', () => {
    expect(unreadableOf(undefined)).toBeUndefined();
    expect(unreadableOf(null)).toBeUndefined();
    expect(unreadableOf({})).toBeUndefined();
  });

  it.each(['staff', 7, ['staff']])('is not absent when %j is in the place of what holds it', (realm) => {
    expect(unreadableOf(realm)).toEqual(['roles']);
  });

  it('can be in an item of a list', () => {
    const byIndex = new AuthoritiesContextBuilder({ claimsMapping: { roles: 'orgs.0.roles' } });

    const { user } = byIndex.build({ user: { sub: 'user-1', orgs: [{ roles: ['staff'] }] } });
    expect(user.roles).toEqual(['staff']);
    expect(byIndex.build({ user: { sub: 'user-1', orgs: [] } }).user.unreadable).toBeUndefined();
  });
});

describe('a text a claimsResolver gives', () => {
  const withRoles = (roles: unknown, logger?: { warn(message: string): void }) =>
    new AuthoritiesContextBuilder({
      claimsResolver: () => ({ roles, permissions: [], claims: {} }) as never,
      logger,
    });
  const signedIn = { user: { sub: 'user-1' } };

  it.each(['staff', 'staff,editor', 'staff editor', 'staff;editor', 'cn=staff,ou=eu', ''])('%j is no list', (text) => {
    expect(withRoles(text).build(signedIn).user).toMatchObject({ roles: [], unreadable: ['roles'] });
  });

  it('is logged once for the resolver, without the text', () => {
    const warn = jest.fn();
    const builder = withRoles('staff-of-the-text', { warn });
    builder.build(signedIn);
    builder.build(signedIn);
    withRoles(['staff'], { warn }).build(signedIn);

    expect(warn.mock.calls).toEqual([[expect.stringContaining('gave a text for `roles`, where a list')]]);
    expect(warn.mock.calls[0][0]).not.toContain('staff-of-the-text');
  });

  it('is a name whole in a list, and a mapped claim is split at its spaces only', () => {
    expect(withRoles(['staff, editor']).build(signedIn).user.roles).toEqual(['staff, editor']);
    const mapped = new AuthoritiesContextBuilder({ claimsMapping: { roles: 'groups' } });
    expect(mapped.build({ user: { sub: 'user-1', groups: 'cn=staff,ou=eu editor' } }).user.roles).toEqual([
      'cn=staff,ou=eu',
      'editor',
    ]);
  });
});

describe('a claimsResolver without an answer', () => {
  it('leaves the rules on roles and permissions undecided', async () => {
    const builder = new AuthoritiesContextBuilder({ claimsResolver: () => ({ claims: {} }) as never });
    const ctx = builder.build({ user: { sub: 'user-1' } });

    expect(ctx.user).toMatchObject({ roles: [], permissions: [], unreadable: ['roles', 'permissions'] });
    expect((await engine.evaluate({ not: { roles: { any: ['suspended'] } } }, ctx)).granted).toBe(false);
  });
});

describe("a guard, a custom evaluator and a relationship of a caller whose roles or permissions can't be read", () => {
  const guard = jest.fn();
  const evaluate = jest.fn();
  const check = jest.fn();
  const evaluators = new AuthoritiesEvaluatorRegistry();
  evaluators.register('ownCheck', { name: 'ownCheck', evaluate });
  const withOwnCode = new AuthoritiesEngine(new AuthoritiesProfileRegistry(), evaluators);

  const fromResolver = (lists: object) =>
    new AuthoritiesContextBuilder({
      claimsResolver: () => ({ roles: [], permissions: [], claims: {}, ...lists }),
      relationshipResolver: { check },
    }).build({ user: { sub: 'user-1' } });
  const fromClaims = (claims: object) =>
    new AuthoritiesContextBuilder({ relationshipResolver: { check } }).build({ user: { sub: 'user-1', ...claims } });

  beforeEach(() => {
    guard.mockReset().mockResolvedValue(true);
    evaluate.mockReset().mockResolvedValue({ granted: true, evaluatedPolicies: [] });
    check.mockReset().mockResolvedValue(true);
  });

  const kinds: Array<[string, AuthoritiesPolicyMetadata, jest.Mock]> = [
    ['guards', { guards: [guard] }, guard],
    ['custom.ownCheck', { custom: { ownCheck: {} } }, evaluate],
    ['relationships', { relationships: { type: 'owner', resource: 'site', resourceId: 'site-1' } }, check],
  ];

  describe.each(kinds)('%s', (path, rule, code) => {
    it.each<[Field, unknown]>([
      ['roles', 'staff,editor'],
      ['roles', 'staff'],
      ['roles', ''],
      ['roles', undefined],
      ['permissions', 'read write'],
      ['permissions', 'read'],
      ['permissions', { read: true }],
    ])('is undecided and not called when a resolver gives the %s %j', async (field, value) => {
      const ctx = fromResolver({ [field]: value });
      const result = await withOwnCode.evaluate(rule, ctx);

      expect(result.deniedBy).toMatch(new RegExp(`^${path}: `));
      expect(result).toMatchObject({
        granted: false,
        unresolved: true,
        deniedBy: expect.stringContaining(
          `could not be checked: what gives the ${field} can't be read as a list of names`,
        ),
        denial: { path },
        evaluatedPolicies: [path],
      });
      for (const around of [{ not: rule }, { not: { not: rule } }, { anyOf: [rule] }]) {
        expect((await withOwnCode.evaluate(around, ctx)).granted).toBe(false);
      }
      expect(code).not.toHaveBeenCalled();
    });

    it.each<[Field, unknown]>([
      ['roles', { staff: true }],
      ['permissions', [{ name: 'read' }]],
    ])('is undecided and not called for a claim %s of another shape', async (field, value) => {
      const result = await withOwnCode.evaluate(rule, fromClaims({ [field]: value }));

      expect(result).toMatchObject({ granted: false, unresolved: true });
      expect(code).not.toHaveBeenCalled();
    });

    it('decides for a caller whose lists can be read, empty ones included', async () => {
      const contexts = [fromResolver({ roles: ['staff'] }), fromResolver({}), fromClaims({ roles: 'staff editor' })];
      for (const ctx of contexts) expect((await withOwnCode.evaluate(rule, ctx)).granted).toBe(true);
      expect(code).toHaveBeenCalledTimes(contexts.length);
    });

    it('grants beside another branch of anyOf that holds', async () => {
      const ctx = fromResolver({ roles: ['staff'], permissions: 'read' });

      expect((await withOwnCode.evaluate({ anyOf: [rule, { roles: { any: ['staff'] } }] }, ctx)).granted).toBe(true);
      expect(code).not.toHaveBeenCalled();
    });
  });
});
