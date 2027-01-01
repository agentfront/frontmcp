import { AuthoritiesEngine } from '../authorities.engine';
import { evaluateAbac } from '../authorities.evaluator';
import { AuthoritiesEvaluatorRegistry, AuthoritiesProfileRegistry } from '../authorities.registry';
import type {
  AbacOperator,
  AuthoritiesEvaluationContext,
  AuthoritiesEvaluator,
  AuthoritiesPolicyMetadata,
} from '../authorities.types';

/** A condition is true, false or undecided. An undecided one denies, and `not` keeps the denial. */

const isMember: AuthoritiesPolicyMetadata = { roles: { any: ['member'] } };
const isAdmin: AuthoritiesPolicyMetadata = { roles: { any: ['admin'] } };

function contextWith(value: unknown): AuthoritiesEvaluationContext {
  return {
    user: { sub: 'user-1', roles: ['member'], permissions: [], claims: { value } },
    input: { value },
    env: {},
    relationships: { check: async () => value as boolean },
  };
}

function engineWith(evaluators: Record<string, AuthoritiesEvaluator> = {}): AuthoritiesEngine {
  const registry = new AuthoritiesEvaluatorRegistry();
  registry.registerAll(evaluators);
  return new AuthoritiesEngine(new AuthoritiesProfileRegistry(), registry);
}

const evaluate = (rule: AuthoritiesPolicyMetadata, value: unknown) => engineWith().evaluate(rule, contextWith(value));
const condition = (op: AbacOperator, value: unknown, path = 'claims.value'): AuthoritiesPolicyMetadata => ({
  attributes: { conditions: [{ path, op, value }] },
});

const text = 'eu';
const numericText = '5';
const list = ['eu'];
const object = { name: 'eu' };
const notFinite = [NaN, Infinity, -Infinity];

/** Each operator with the value of a rule, and values it does not compare with that one. */
const otherTypes: Array<[AbacOperator, unknown, unknown[]]> = [
  ['eq', 'eu', [5, true, list, object, ...notFinite]],
  ['eq', 5, [text, numericText, true, list, object, ...notFinite]],
  ['eq', true, [text, 'true', 1, list, object]],
  ['neq', 'eu', [5, true, list, object, ...notFinite]],
  ['neq', 5, [text, numericText, true, list, object, ...notFinite]],
  ['in', ['eu'], [5, true, list, object, ...notFinite]],
  ['notIn', ['eu'], [5, true, list, object, ...notFinite]],
  ['notIn', [5], [text, numericText, true, list, object, ...notFinite]],
  ...(['gt', 'gte', 'lt', 'lte'] as const).map((op): [AbacOperator, unknown, unknown[]] => [
    op,
    3,
    [text, numericText, true, list, object, ...notFinite],
  ]),
  ['contains', 'eu', [5, true, object, [5], [{ name: 'eu' }], ['us', { name: 'eu' }], ...notFinite]],
  ['contains', 5, [text, numericText, 5, true, object, ['5'], ['eu']]],
  ['startsWith', 'e', [5, true, list, object, ...notFinite]],
  ['endsWith', 'u', [5, true, list, object, ...notFinite]],
  ['matches', '^eu$', [5, true, list, object, ...notFinite]],
];

describe('a condition on a value its operator does not compare', () => {
  const cases = otherTypes.flatMap(([op, value, actuals]) => actuals.map((actual) => ({ op, value, actual })));

  it.each(cases)('$op $value denies $actual, under not, anyOf and allOf too', async ({ op, value, actual }) => {
    const rule = condition(op, value);
    const undecided: AuthoritiesPolicyMetadata[] = [
      rule,
      { not: rule },
      { not: { not: rule } },
      { anyOf: [isAdmin, { not: rule }] },
      { not: { anyOf: [isAdmin, rule] } },
      { allOf: [isMember, { not: rule }] },
      { not: { allOf: [isMember, rule] } },
    ];

    for (const policy of undecided) {
      expect(await evaluate(policy, actual)).toMatchObject({ granted: false, unresolved: true });
    }
    expect((await evaluate({ anyOf: [{ not: rule }, isMember] }, actual)).granted).toBe(true);
  });

  it('holds for a value a reference gives, and for match', async () => {
    const byInput = condition('gt', { fromInput: 'value' }, 'user.level');
    const ctx = contextWith(numericText);
    const caller = { ...ctx, user: { ...ctx.user, level: 7 } } as AuthoritiesEvaluationContext;
    const byMatch: AuthoritiesPolicyMetadata = { attributes: { match: { 'claims.value': 5 } } };

    for (const policy of [byInput, { not: byInput }, byMatch, { not: byMatch }]) {
      expect(await engineWith().evaluate(policy, caller)).toMatchObject({ granted: false, unresolved: true });
    }
  });

  it.each<[AbacOperator, unknown, unknown, string]>([
    ['gt', 3, '5', "'gt' does not compare text with number"],
    ['neq', 'eu', ['eu', 5], "'neq' does not compare list (text, number) with text"],
    ['lt', 3, NaN, "'lt' does not compare number that is not finite with number"],
  ])('names the two types: %s %j', (op, value, actual, reason) => {
    const { deniedBy } = evaluateAbac({ conditions: [{ path: 'claims.value', op, value }] }, contextWith(actual));

    expect(deniedBy).toBe(`attributes.conditions: 'claims.value' could not be checked: ${reason}`);
  });
});

describe('a list with items of several types', () => {
  it.each([
    [2, true],
    ['guest', true],
    ['admin', false],
    ['1', false],
    [true, false],
  ])(
    "notIn [1, 'admin'] decides on a value of one of them, not on one it has in another type: %j",
    async (value, granted) => {
      expect((await evaluate(condition('notIn', [1, 'admin']), value)).granted).toBe(granted);
    },
  );

  it('can name a value in both types', async () => {
    const neither = condition('notIn', [7, '7']);

    expect((await evaluate(neither, '8')).granted).toBe(true);
    expect((await evaluate(neither, 8)).granted).toBe(true);
    expect((await evaluate(neither, '7')).granted).toBe(false);
  });
});

describe('a null the rule names', () => {
  it.each([text, 5, true, [list], object])('is no value that is there: %j', async (value) => {
    expect((await evaluate(condition('neq', null), value)).granted).toBe(true);
    expect((await evaluate(condition('eq', null), value)).granted).toBe(false);
  });
});

describe('the logic of the three outcomes', () => {
  type Outcome = 'true' | 'false' | 'undecided';
  const ruleOf: Record<Outcome, AuthoritiesPolicyMetadata> = {
    true: condition('eq', 'eu'),
    false: condition('eq', 'us'),
    undecided: condition('eq', 'eu', 'claims.missing'),
  };
  const outcomeOf = async (rule: AuthoritiesPolicyMetadata): Promise<Outcome> => {
    const { granted, unresolved } = await evaluate(rule, 'eu');
    return granted ? 'true' : unresolved ? 'undecided' : 'false';
  };

  it.each<[Outcome, Outcome, Outcome, Outcome]>([
    ['true', 'true', 'true', 'true'],
    ['true', 'false', 'false', 'true'],
    ['true', 'undecided', 'undecided', 'true'],
    ['false', 'true', 'false', 'true'],
    ['false', 'false', 'false', 'false'],
    ['false', 'undecided', 'false', 'undecided'],
    ['undecided', 'true', 'undecided', 'true'],
    ['undecided', 'false', 'false', 'undecided'],
    ['undecided', 'undecided', 'undecided', 'undecided'],
  ])('%s with %s is %s in allOf and %s in anyOf', async (left, right, inAll, inAny) => {
    const rules = [ruleOf[left], ruleOf[right]];

    expect(await outcomeOf({ allOf: rules })).toBe(inAll);
    expect(await outcomeOf({ anyOf: rules })).toBe(inAny);
    expect(await outcomeOf({ ...rules[0], allOf: [rules[1]] })).toBe(inAll);
    expect(await outcomeOf({ operator: 'OR', ...rules[0], allOf: [rules[1]] })).toBe(inAny);
  });

  it.each<[Outcome, Outcome]>([
    ['true', 'false'],
    ['false', 'true'],
    ['undecided', 'undecided'],
  ])('not %s is %s', async (inner, outcome) => {
    expect(await outcomeOf({ not: ruleOf[inner] })).toBe(outcome);
  });
});

describe('an answer of the code of the server', () => {
  const lookup = (granted: unknown): AuthoritiesEvaluator => ({
    name: 'lookup',
    evaluate: async () => ({ granted: granted as boolean, evaluatedPolicies: [] }),
  });
  const rules: Array<[string, AuthoritiesPolicyMetadata]> = [
    ['a guard', { guards: [({ input }) => input['value'] as boolean] }],
    ['a relationship resolver', { relationships: { type: 'blocked', resource: 'org', resourceId: 'org-1' } }],
    ['a custom evaluator', { custom: { lookup: {} } }],
  ];

  it.each(rules)('%s decides with true and false, and denies without an answer', async (_label, rule) => {
    const answer = async (policy: AuthoritiesPolicyMetadata, value: unknown) =>
      (await engineWith({ lookup: lookup(value) }).evaluate(policy, contextWith(value))).granted;

    expect([await answer(rule, true), await answer(rule, false)]).toEqual([true, false]);
    expect([await answer({ not: rule }, true), await answer({ not: rule }, false)]).toEqual([false, true]);
    for (const none of [undefined, null]) {
      expect([await answer(rule, none), await answer({ not: rule }, none)]).toEqual([false, false]);
    }
  });

  it('a guard that answers with a message denies the caller, and `not` admits them', async () => {
    const guards = [() => 'not on the list'];

    expect((await evaluate({ not: { guards } }, text)).granted).toBe(true);
  });
});
