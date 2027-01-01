import { findConditionsNeedingValue } from '../authorities.missing-values';
import type { AbacOperator, AuthoritiesPolicyMetadata } from '../authorities.types';

const when = (path: string, op: AbacOperator, value: unknown): AuthoritiesPolicyMetadata => ({
  attributes: { conditions: [{ path, op, value }] },
});
const status = (op: AbacOperator, value: unknown) => when('claims.status', op, value);
const isAdmin = { roles: { any: ['admin'] } };

const NEEDING: Array<[string, AuthoritiesPolicyMetadata, string[]]> = [
  ['neq', status('neq', 'suspended'), ['attributes.conditions[0] neq']],
  ['notIn', status('notIn', ['suspended']), ['attributes.conditions[0] notIn']],
  ['not around eq', { not: status('eq', 'suspended') }, ['not.attributes.conditions[0] eq']],
  ['not around match', { not: { attributes: { match: { 'claims.status': 'x' } } } }, ['not.attributes.match eq']],
  ['not around contains', { not: status('contains', 'x') }, ['not.attributes.conditions[0] contains']],
  ['three nots', { not: { not: { not: status('eq', 'x') } } }, ['not.not.not.attributes.conditions[0] eq']],
  ['beside roles', { ...isAdmin, ...status('neq', 'x') }, ['attributes.conditions[0] neq']],
  ['one of an anyOf', { anyOf: [isAdmin, status('neq', 'x')] }, ['anyOf[1].attributes.conditions[0] neq']],
  ['operator OR', { operator: 'OR', ...isAdmin, ...status('neq', 'x') }, ['attributes.conditions[0] neq']],
  [
    'not around an allOf',
    { not: { allOf: [isAdmin, status('eq', 'x')] } },
    ['not.allOf[1].attributes.conditions[0] eq'],
  ],
  ['a null to be equal to', status('eq', null), ['attributes.conditions[0] eq']],
  ['an empty text to be equal to', status('eq', ''), ['attributes.conditions[0] eq']],
  [
    'a value there may be none of',
    { not: when('user.roles', 'contains', 'x') },
    ['not.attributes.conditions[0] contains'],
  ],
  [
    'a list that is asked to exist only',
    { allOf: [when('claims.groups', 'exists', true), { not: when('claims.groups', 'contains', 'x') }] },
    ['allOf[0].attributes.conditions[0] exists', 'allOf[1].not.attributes.conditions[0] contains'],
  ],
  [
    'a member of another object than the one it asks for',
    { anyOf: [when('claims.organization', 'empty', true), when('claims.org.id', 'neq', 'x')] },
    ['anyOf[1].attributes.conditions[0] neq'],
  ],
];

const DECIDED: Array<[string, AuthoritiesPolicyMetadata]> = [
  ['roles', isAdmin],
  ['not around roles', { not: isAdmin }],
  ['eq', status('eq', 'active')],
  ['in', status('in', ['active'])],
  ['gt', status('gt', 5)],
  ['two nots around eq', { not: { not: status('eq', 'active') } }],
  ['exists', status('exists', true)],
  ['not exists', status('exists', false)],
  ['empty', status('empty', true)],
  ['neq beside empty: true', { anyOf: [status('empty', true), status('neq', 'x')] }],
  ['neq beside exists: false', { anyOf: [status('exists', false), status('neq', 'x')] }],
  [
    'neq beside empty: true by the other path',
    { anyOf: [status('empty', true), when('user.claims.status', 'neq', 'x')] },
  ],
  [
    'neq on a member of an object it admits without',
    { anyOf: [when('claims.org', 'empty', true), when('claims.org.id', 'neq', 'x')] },
  ],
  ['neq with empty: false', { allOf: [status('empty', false), status('neq', 'x')] }],
  [
    'neq with exists: true in one list',
    {
      attributes: {
        conditions: [
          { path: 'claims.status', op: 'exists', value: true },
          { path: 'claims.status', op: 'neq', value: 'x' },
        ],
      },
    },
  ],
];

describe('findConditionsNeedingValue', () => {
  const found = (rule: AuthoritiesPolicyMetadata, mayBeMissing?: (path: string) => boolean) =>
    findConditionsNeedingValue(rule, mayBeMissing).map(({ at, op }) => `${at} ${op}`);

  it.each(NEEDING)('names the condition of %s', (_shape, rule, expected) => {
    expect(found(rule)).toEqual(expected);
  });

  it.each(DECIDED)('names none for %s', (_shape, rule) => {
    expect(found(rule)).toEqual([]);
  });

  it('names a path once for each of its conditions, and no path that always has a value', () => {
    const rule = { allOf: [status('neq', 'x'), status('notIn', ['y']), when('claims.org', 'neq', 'z')] };
    expect(findConditionsNeedingValue(rule, (path) => path !== 'claims.org')).toEqual([
      { at: 'allOf[0].attributes.conditions[0]', path: 'claims.status', op: 'neq' },
      { at: 'allOf[1].attributes.conditions[0]', path: 'claims.status', op: 'notIn' },
    ]);
  });
});
