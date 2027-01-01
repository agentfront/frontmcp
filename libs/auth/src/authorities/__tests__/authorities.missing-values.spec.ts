import { AuthoritiesEngine } from '../authorities.engine';
import { evaluateAbac } from '../authorities.evaluator';
import { AuthoritiesEvaluatorRegistry, AuthoritiesProfileRegistry } from '../authorities.registry';
import type { AbacOperator, AuthoritiesEvaluationContext, AuthoritiesPolicyMetadata } from '../authorities.types';

/** The value a condition's `path` reads is one side of the comparison: without it the condition can't be checked. */

const engine = new AuthoritiesEngine(new AuthoritiesProfileRegistry(), new AuthoritiesEvaluatorRegistry());

interface Values {
  input?: Record<string, unknown>;
  claims?: Record<string, unknown>;
  env?: Record<string, unknown>;
}

function contextWith({ input = {}, claims = {}, env = {} }: Values): AuthoritiesEvaluationContext {
  return {
    user: { sub: 'user-1', roles: [], permissions: [], claims },
    input,
    env,
    relationships: { check: async () => false },
  };
}

function condition(path: string, op: AbacOperator, value: unknown): AuthoritiesPolicyMetadata {
  return { attributes: { conditions: [{ path, op, value }] } };
}

/** Each operator that compares two values, with one it compares to, one that passes and one that doesn't. */
const comparisons: Array<[AbacOperator, unknown, unknown, unknown]> = [
  ['eq', 'eu', 'eu', 'us'],
  ['neq', 'eu', 'us', 'eu'],
  ['in', ['eu'], 'eu', 'us'],
  ['notIn', ['eu'], 'us', 'eu'],
  ['gt', 5, 6, 5],
  ['gte', 5, 5, 4],
  ['lt', 5, 4, 5],
  ['lte', 5, 5, 6],
  ['contains', 'eu', ['eu'], ['us']],
  ['startsWith', 'e', 'eu', 'us'],
  ['endsWith', 'u', 'eu', 'us'],
  ['matches', '^eu$', 'eu', 'us'],
];

const missingValues: Array<[string, Record<string, unknown>, string]> = [
  ['absent', {}, 'it is missing'],
  ['null', { region: null }, 'it is missing'],
  ['an empty text', { region: '' }, 'it is empty'],
  ['an empty list', { region: [] }, 'it is empty'],
];

describe.each(['input', 'claims', 'env'] as const)('a condition on %s.*', (source) => {
  const path = `${source}.region`;

  it.each(comparisons)('%s decides on a value that is there', async (op, value, passing, failing) => {
    const rule = condition(path, op, value);
    const grants = async (policy: AuthoritiesPolicyMetadata, region: unknown) =>
      (await engine.evaluate(policy, contextWith({ [source]: { region } }))).granted;

    expect([await grants(rule, passing), await grants(rule, failing)]).toEqual([true, false]);
    expect([await grants({ not: rule }, passing), await grants({ not: rule }, failing)]).toEqual([false, true]);
  });

  describe.each(missingValues)('whose value is %s', (_label, values, reason) => {
    const ctx = contextWith({ [source]: values });

    it.each(comparisons)('denies %s, under not too', async (op, value) => {
      const rule = condition(path, op, value);

      for (const policy of [rule, { not: rule }]) {
        expect(await engine.evaluate(policy, ctx)).toMatchObject({
          granted: false,
          unresolved: true,
          deniedBy: `attributes.conditions: '${path}' could not be checked: ${reason}`,
        });
      }
    });

    it('denies match, under not too', async () => {
      const rule = { attributes: { match: { [path]: 'eu' } } };

      for (const policy of [rule, { not: rule }]) {
        expect(await engine.evaluate(policy, ctx)).toMatchObject({
          granted: false,
          unresolved: true,
          deniedBy: `attributes.match: '${path}' could not be checked: ${reason}`,
        });
      }
    });
  });
});

describe('exists', () => {
  const answers = async (input: Record<string, unknown>) => {
    const rules = [true, false].map((value) => condition('input.region', 'exists', value));
    const results = await Promise.all(
      [...rules, ...rules.map((not) => ({ not }))].map((rule) => engine.evaluate(rule, contextWith({ input }))),
    );
    return results.map(({ granted }) => granted);
  };

  it('decides on a value that is there, and on one that is absent or null', async () => {
    expect(await answers({ region: 'eu' })).toEqual([true, false, false, true]);
    expect(await answers({ region: 0 })).toEqual([true, false, false, true]);
    expect(await answers({ region: false })).toEqual([true, false, false, true]);
    expect(await answers({})).toEqual([false, true, true, false]);
    expect(await answers({ region: null })).toEqual([false, true, true, false]);
  });

  it.each([[''], [[]]])('denies on %j, which is neither there nor left out', async (region) => {
    expect(await answers({ region })).toEqual([false, false, false, false]);
  });
});

describe('a claim whose path goes through a value which is no object', () => {
  const status = (op: AbacOperator, value: unknown) => condition('claims.org.status', op, value);

  it.each([['acme'], [7], [true], [['active']]])('is undecided for %j, for empty and exists too', async (org) => {
    for (const rule of [status('empty', true), status('empty', false), status('exists', false), status('neq', 'x')]) {
      for (const policy of [rule, { not: rule }]) {
        expect(await engine.evaluate(policy, contextWith({ claims: { org } }))).toMatchObject({
          granted: false,
          unresolved: true,
          deniedBy: expect.stringContaining('could not be checked: a value on the way to it is no object'),
        });
      }
    }
  });

  it.each([[undefined], [null], [{}]])('has no value for %j', async (org) => {
    for (const rule of [status('empty', true), status('exists', false)])
      expect((await engine.evaluate(rule, contextWith({ claims: { org } }))).granted).toBe(true);
  });

  it('is undecided by the other name of the claims, and below another field of the user', async () => {
    const user = { sub: 'user-1', roles: [], permissions: [], claims: { org: 'acme' }, tenantId: 'acme' };
    for (const path of ['user.claims.org.status', 'user.tenantId.region', 'user.sub.issuer']) {
      const context = { ...contextWith({}), user };
      expect(await engine.evaluate(condition(path, 'empty', true), context)).toMatchObject({ unresolved: true });
    }
  });

  it('reads an item of a list by its index, and what a list has of its own', async () => {
    const claims = { groups: ['staff'] };
    const first = condition('claims.groups.0', 'eq', 'staff');
    for (const rule of [first, condition('claims.groups.1', 'empty', true), condition('claims.groups.length', 'eq', 1)])
      expect((await engine.evaluate(rule, contextWith({ claims }))).granted).toBe(true);
  });
});

describe('an argument whose path goes through a value which is no object', () => {
  const team = (op: AbacOperator, value: unknown) => condition('input.filter.team', op, value);

  it.each([['sales'], [7], [true], [['sales']], [undefined], [null], [{}]])('is missing for %j', async (filter) => {
    const context = contextWith({ input: { filter } });
    const outcomeOf = async (rule: AuthoritiesPolicyMetadata) => {
      const { granted, unresolved } = await engine.evaluate(rule, context);
      return granted || (unresolved ? 'undecided' : false);
    };

    for (const rule of [team('empty', true), team('exists', false)])
      expect([await outcomeOf(rule), await outcomeOf({ not: rule })]).toEqual([true, false]);
    for (const rule of [team('empty', false), team('exists', true)])
      expect([await outcomeOf(rule), await outcomeOf({ not: rule })]).toEqual([false, true]);
    expect([await outcomeOf(team('neq', 'x')), await outcomeOf({ not: team('neq', 'x') })]).toEqual([
      'undecided',
      'undecided',
    ]);
  });
});

describe('a rule that admits a missing value', () => {
  const notSuspended: AuthoritiesPolicyMetadata = {
    anyOf: [condition('claims.status', 'exists', false), condition('claims.status', 'neq', 'suspended')],
  };

  it.each([
    [{}, true],
    [{ status: 'active' }, true],
    [{ status: 'suspended' }, false],
  ])('says so with exists: %j', async (claims, granted) => {
    expect((await engine.evaluate(notSuspended, contextWith({ claims }))).granted).toBe(granted);
  });
});

describe('the denial of a condition without a value', () => {
  it('names what the rule compares with and what the path gave', () => {
    const result = evaluateAbac(
      { conditions: [{ path: 'claims.status', op: 'neq', value: 'suspended' }] },
      contextWith({}),
    );

    expect(result.denial).toEqual({
      kind: 'attributes',
      path: 'attributes.conditions[0]',
      expected: 'suspended',
      actual: undefined,
    });
  });

  it('gives way to a condition that fails', () => {
    const conditions = [
      { path: 'claims.status', op: 'neq' as const, value: 'suspended' },
      { path: 'claims.org', op: 'eq' as const, value: 'org-2' },
    ];

    const result = evaluateAbac({ conditions }, contextWith({ claims: { org: 'org-1' } }));

    expect(result.unresolved).toBeUndefined();
    expect(result.deniedBy).toContain("'claims.org' failed 'eq'");
  });
});

describe('a relationship of a caller without a subject', () => {
  it('denies, under not too', async () => {
    const blocked: AuthoritiesPolicyMetadata = {
      relationships: { type: 'blocked', resource: 'org', resourceId: 'org-1' },
    };
    const ctx = contextWith({});
    const anonymous = { ...ctx, user: { ...ctx.user, sub: undefined } };

    expect((await engine.evaluate({ not: blocked }, ctx)).granted).toBe(true);
    for (const policy of [blocked, { not: blocked }]) {
      expect(await engine.evaluate(policy, anonymous)).toMatchObject({ granted: false, unresolved: true });
    }
  });
});

describe('while a list is made (argumentsPending)', () => {
  const evaluate = async (policy: AuthoritiesPolicyMetadata) =>
    (await engine.evaluate(policy, { ...contextWith({}), argumentsPending: true })).granted;

  it('compares a condition on input.* without a value', async () => {
    expect(await evaluate(condition('input.region', 'neq', 'eu'))).toBe(true);
    expect(await evaluate({ not: condition('input.amount', 'gt', 100) })).toBe(true);
    expect(await evaluate(condition('input.region', 'eq', 'eu'))).toBe(false);
  });

  it('denies a condition that lacks a claim, or the argument it compares with', async () => {
    expect(await evaluate(condition('claims.status', 'neq', 'suspended'))).toBe(false);
    expect(await evaluate(condition('user.sub', 'neq', { fromInput: 'owner' }))).toBe(false);
  });
});
