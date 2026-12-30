import { AuthoritiesEngine } from '../authorities.engine';
import { AuthoritiesEvaluatorRegistry, AuthoritiesProfileRegistry } from '../authorities.registry';
import type { AuthoritiesPolicyMetadata } from '../authorities.types';

const ABOVE_THE_LIMIT = 'above';

jest.mock('@frontmcp/utils', () => ({
  ...jest.requireActual('@frontmcp/utils'),
  matchLimitCheck: () => (value: unknown) =>
    value === ABOVE_THE_LIMIT ? { path: [], message: 'above the limit' } : undefined,
}));

function evaluate(policy: AuthoritiesPolicyMetadata, name: string) {
  return new AuthoritiesEngine(new AuthoritiesProfileRegistry(), new AuthoritiesEvaluatorRegistry()).evaluate(policy, {
    user: { sub: 'user-1', roles: [], permissions: [], claims: { name } },
    input: {},
    env: {},
    relationships: { check: async () => false },
  });
}

describe('a value above the step limit for the pattern of a `matches` rule', () => {
  const letters: AuthoritiesPolicyMetadata = {
    attributes: { conditions: [{ path: 'claims.name', op: 'matches', value: '^[a-z]+$' }] },
  };
  const admin: AuthoritiesPolicyMetadata = { roles: { any: ['admin'] } };

  it.each<[string, AuthoritiesPolicyMetadata]>([
    ['the rule', letters],
    ['not around it', { not: letters }],
    ['not around anyOf', { not: { anyOf: [admin, letters] } }],
    ['not around the operator OR', { not: { ...admin, ...letters, operator: 'OR' } }],
  ])('is denied as unresolved by %s', async (_name, policy) => {
    expect(await evaluate(policy, ABOVE_THE_LIMIT)).toMatchObject({
      granted: false,
      unresolved: true,
      deniedBy:
        "attributes.conditions: 'claims.name' could not be checked: the pattern can take too long to match the value",
    });
  });

  it('is granted by another rule beside it', async () => {
    expect((await evaluate({ anyOf: [letters, { not: admin }] }, ABOVE_THE_LIMIT)).granted).toBe(true);
  });

  it('is no reason to deny another value that matches', async () => {
    expect((await evaluate(letters, 'below')).granted).toBe(true);
  });
});
