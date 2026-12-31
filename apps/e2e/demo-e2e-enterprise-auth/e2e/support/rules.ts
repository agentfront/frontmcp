/**
 * The rules of the sign-in extensions whose code is not here yet, by the part that brings it. Their tests run as
 * expected failures: one that starts to pass turns red until its rule is taken out of this list. AUTH_EXT_PARTS=S,E
 * expects the rules of those parts to hold already.
 */
const PENDING_RULES: Record<string, string[]> = {
  /** The token endpoint and machines. `scope` is no numbered rule: see its test. */
  S: ['scope', '2.1', '2.2', '2.3', '2.4'],
  /** People an identity provider names. */
  E: [],
  /** FrontMCP as the client. */
  C: [],
};

const partsHere = (process.env['AUTH_EXT_PARTS'] ?? '').split(',');
const pending = Object.entries(PENDING_RULES).flatMap(([part, rules]) => (partsHere.includes(part) ? [] : rules));

/** A test of a rule of the design, named by its number; `4.2 and 2.1` needs both. */
export function ruleTest(rules: string, name: string, run: () => Promise<void>, timeout?: number): void {
  const isPending = rules.split(' and ').some((rule) => pending.includes(rule));
  const test = isPending ? it.failing : it;
  test(`[${rules}] ${name}`, run, timeout);
}
