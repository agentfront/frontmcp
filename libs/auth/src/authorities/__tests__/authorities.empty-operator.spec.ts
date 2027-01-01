import { AuthoritiesEngine } from '../authorities.engine';
import { AuthoritiesEvaluatorRegistry, AuthoritiesProfileRegistry } from '../authorities.registry';
import { abacConditionSchema } from '../authorities.schema';
import type { AbacOperator, AuthoritiesPolicyMetadata } from '../authorities.types';
import { findAuthoritiesRuleProblems } from '../authorities.validation';

const engine = new AuthoritiesEngine(new AuthoritiesProfileRegistry(), new AuthoritiesEvaluatorRegistry());

const when = (path: string, op: AbacOperator, value: unknown): AuthoritiesPolicyMetadata => ({
  attributes: { conditions: [{ path, op, value }] },
});

async function grants(rule: AuthoritiesPolicyMetadata, claims: Record<string, unknown>, more: object = {}) {
  const { granted } = await engine.evaluate(rule, {
    user: { sub: 'ada', roles: [], permissions: [], claims },
    input: {},
    env: {},
    relationships: { check: async () => false },
    ...more,
  });
  return granted;
}

const NO_VALUE: Array<[string, Record<string, unknown>]> = [
  ['absent', {}],
  ['null', { status: null }],
  ['an empty text', { status: '' }],
  ['an empty list', { status: [] }],
];
const VALUES: Array<[string, unknown]> = [
  ['a text', 'active'],
  ['zero', 0],
  ['false', false],
  ['a list', ['active']],
  ['an object', {}],
];

describe('the empty operator', () => {
  it.each(NO_VALUE)('true holds for a value that is %s, and false does not', async (_how, claims) => {
    expect(await grants(when('claims.status', 'empty', true), claims)).toBe(true);
    expect(await grants(when('claims.status', 'empty', false), claims)).toBe(false);
    expect(await grants({ not: when('claims.status', 'empty', true) }, claims)).toBe(false);
    expect(await grants({ not: when('claims.status', 'empty', false) }, claims)).toBe(true);
  });

  it.each(VALUES)('false holds for %s, and true does not', async (_what, status) => {
    expect(await grants(when('claims.status', 'empty', true), { status })).toBe(false);
    expect(await grants(when('claims.status', 'empty', false), { status })).toBe(true);
  });

  it('admits who has no value beside a condition that leaves one out', async () => {
    const notSuspended = {
      anyOf: [when('claims.status', 'empty', true), when('claims.status', 'neq', 'suspended')],
    };
    for (const [, claims] of NO_VALUE) expect(await grants(notSuspended, claims)).toBe(true);
    expect(await grants(notSuspended, { status: 'active' })).toBe(true);
    expect(await grants(notSuspended, { status: 'suspended' })).toBe(false);
  });

  it('decides about the arguments of a list, which has none', async () => {
    const pending = { argumentsPending: true };
    expect(await grants(when('input.region', 'empty', true), {}, pending)).toBe(true);
    expect(await grants(when('input.region', 'empty', false), {}, pending)).toBe(false);
  });

  it('does not decide about a list of roles nobody can read', async () => {
    const user = { sub: 'ada', roles: [], permissions: [], claims: {}, unreadable: ['roles'] };
    expect(await grants(when('user.roles', 'empty', true), {}, { user })).toBe(false);
    expect(await grants({ not: when('user.roles', 'empty', false) }, {}, { user })).toBe(false);
  });

  it('takes true or false', () => {
    expect(findAuthoritiesRuleProblems(when('claims.status', 'empty', false))).toEqual([]);
    expect(findAuthoritiesRuleProblems(when('claims.status', 'empty', 'yes'))).toEqual([
      '.attributes.conditions[0].value must be true or false for "empty"',
    ]);
    expect(abacConditionSchema.safeParse({ path: 'claims.status', op: 'empty', value: true }).success).toBe(true);
  });
});
