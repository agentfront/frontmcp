import { AuthoritiesEngine, AuthoritiesEvaluatorRegistry, AuthoritiesProfileRegistry } from '@frontmcp/auth';

import { warnOfPatternsFromInput } from '../authorities-rules.check';

const matches = (value: unknown) => ({ attributes: { conditions: [{ path: 'claims.org', op: 'matches', value }] } });

function warningsFor(authorities: unknown, profiles: Record<string, unknown> = {}): string[] {
  const registry = new AuthoritiesProfileRegistry();
  registry.registerAll(profiles as Parameters<typeof registry.registerAll>[0]);
  const engine = new AuthoritiesEngine(registry, new AuthoritiesEvaluatorRegistry());
  const warnings: string[] = [];
  warnOfPatternsFromInput(engine, [{ label: 'Tool "read"', authorities }], (message) => warnings.push(message));
  return warnings;
}

describe('the startup warning for a pattern that the caller chooses', () => {
  it('names the entries and profiles, at any depth, in one line', () => {
    const rule = matches({ fromInput: 'pattern' });

    const warnings = warningsFor({ not: { anyOf: [rule] } }, { owner: rule });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('profile "owner", Tool "read"');
  });

  it.each([
    ['a pattern in the rule', matches('^org-')],
    ['a pattern from a claim', matches({ fromClaims: 'pattern' })],
    ['a profile name', 'owner'],
  ])('says nothing for %s', (_label, authorities) => {
    expect(warningsFor(authorities, { owner: matches('^org-') })).toEqual([]);
  });
});
