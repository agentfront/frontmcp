import { AuthoritiesEngine } from '../authorities.engine';
import { evaluateAbac } from '../authorities.evaluator';
import { AuthoritiesEvaluatorRegistry, AuthoritiesProfileRegistry } from '../authorities.registry';
import type { AuthoritiesEvaluationContext, AuthoritiesPolicyMetadata } from '../authorities.types';
import { findAuthoritiesRuleProblems } from '../authorities.validation';

function callerWith(claims: Record<string, unknown>, name = 'ab'): AuthoritiesEvaluationContext {
  return {
    user: { sub: 'user-1', roles: [], permissions: [], claims: { name, ...claims } },
    input: {},
    env: {},
    relationships: { check: async () => false },
  };
}

const nameMatchesClaimedPattern: AuthoritiesPolicyMetadata = {
  attributes: { conditions: [{ path: 'claims.name', op: 'matches', value: { fromClaims: 'pattern' } }] },
};

function evaluate(policy: AuthoritiesPolicyMetadata, ctx: AuthoritiesEvaluationContext) {
  return new AuthoritiesEngine(new AuthoritiesProfileRegistry(), new AuthoritiesEvaluatorRegistry()).evaluate(
    policy,
    ctx,
  );
}

describe('the matches operator', () => {
  it.each([
    ['nested repetition', '(a+)+$'],
    ['overlapping alternatives', '^(a|a)*$'],
    ['overlapping adjacent quantifiers', '^Bearer\\s+(.+)$'],
    ['a syntax error', '[unclosed'],
    ['more than 256 characters', `^${'a'.repeat(300)}$`],
  ])('denies not around a pattern from a claim with %s, without running it', async (_label, pattern) => {
    const result = await evaluate({ not: nameMatchesClaimedPattern }, callerWith({ pattern }));

    expect(result.granted).toBe(false);
    expect(result.unresolved).toBe(true);
    expect(result.deniedBy).toMatch(/^attributes\.conditions: 'claims\.name' could not be checked: the pattern /);
  });

  it('denies a value longer than 10000 characters as unresolved', () => {
    const result = evaluateAbac(
      { conditions: [{ path: 'claims.name', op: 'matches', value: '^a+$' }] },
      callerWith({}, 'a'.repeat(10_001)),
    );

    expect(result.granted).toBe(false);
    expect(result.unresolved).toBe(true);
    expect(result.deniedBy).toBe(
      "attributes.conditions: 'claims.name' could not be checked: the value is longer than 10000 characters",
    );
  });

  it('matches a value of 10000 characters', () => {
    const policy = { conditions: [{ path: 'claims.name', op: 'matches' as const, value: '^a+$' }] };

    expect(evaluateAbac(policy, callerWith({}, 'a'.repeat(10_000))).granted).toBe(true);
    expect(evaluateAbac(policy, callerWith({}, `${'a'.repeat(9_999)}b`))).toMatchObject({ granted: false });
  });

  it('still matches a pattern from a claim that runs in bounded time', async () => {
    const result = await evaluate(nameMatchesClaimedPattern, callerWith({ pattern: '^a+b$' }));

    expect(result.granted).toBe(true);
  });

  it('reads the pattern without flags, as it runs: classes that overlap only with i are kept', async () => {
    const policy = { pattern: '^[A-Z]+[a-z]+$' };
    expect((await evaluate(nameMatchesClaimedPattern, callerWith(policy, 'Ada'))).granted).toBe(true);
    expect((await evaluate(nameMatchesClaimedPattern, callerWith(policy, 'ada'))).granted).toBe(false);
  });

  it('reports a literal pattern with nested repetition when the server starts', () => {
    const problems = findAuthoritiesRuleProblems({
      attributes: { conditions: [{ path: 'claims.name', op: 'matches', value: '(a+)+$' }] },
    });

    expect(problems).toEqual([
      '.attributes.conditions[0].value cannot be used: the pattern is not a valid regular expression, ' +
        'or its matching time can grow very fast with the value',
    ]);
  });

  it('reports a pattern taken from the input when the server starts, wherever it stands in a rule', () => {
    const fromInput: AuthoritiesPolicyMetadata = {
      attributes: { conditions: [{ path: 'claims.name', op: 'matches', value: { fromInput: 'pattern' } }] },
    };
    const needs = 'cannot come from the input for "matches": write the pattern, or read it from a claim';

    expect(findAuthoritiesRuleProblems(fromInput)).toEqual([`.attributes.conditions[0].value ${needs}`]);
    expect(findAuthoritiesRuleProblems({ not: fromInput })).toEqual([`.not.attributes.conditions[0].value ${needs}`]);
    expect(findAuthoritiesRuleProblems({ anyOf: [{ roles: { any: ['admin'] } }, fromInput] })).toEqual([
      `.anyOf[1].attributes.conditions[0].value ${needs}`,
    ]);
    expect(findAuthoritiesRuleProblems(nameMatchesClaimedPattern)).toEqual([]);
  });
});
