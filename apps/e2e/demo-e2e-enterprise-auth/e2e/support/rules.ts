/** A test of a rule of the sign-in extensions, named by its number in their design; `4.2 and 2.1` tests both. */
export function ruleTest(rules: string, name: string, run: () => Promise<void>, timeout?: number): void {
  test(`[${rules}] ${name}`, run, timeout);
}
