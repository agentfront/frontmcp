/**
 * Authorities Evaluation Engine
 *
 * Orchestrates policy evaluation with profile resolution,
 * built-in evaluators, custom evaluators, and combinators.
 *
 * A rule is true, false or undecided (`unresolved`), and only true grants: false wins in `allOf` and `operator: 'AND'`,
 * true wins in `anyOf` and `operator: 'OR'`, both are undecided otherwise, and `not` keeps an undecided rule undecided.
 */

import {
  evaluateAbac,
  evaluateRbacPermissions,
  evaluateRbacRoles,
  evaluateRebac,
  unreadableList,
} from './authorities.evaluator';
import type { AuthoritiesEvaluatorRegistry, AuthoritiesProfileRegistry } from './authorities.registry';
import type {
  AuthoritiesEvaluationContext,
  AuthoritiesMetadata,
  AuthoritiesPolicyMetadata,
  AuthoritiesResult,
  AuthorityGuardFn,
} from './authorities.types';
import { findAuthoritiesProfileProblems, findAuthoritiesRuleProblems } from './authorities.validation';

/**
 * Merges two AuthoritiesResult arrays, combining evaluatedPolicies.
 */
function mergeResult(base: AuthoritiesResult, ...others: AuthoritiesResult[]): AuthoritiesResult {
  const evaluatedPolicies = [...base.evaluatedPolicies];
  for (const other of others) {
    evaluatedPolicies.push(...other.evaluatedPolicies);
  }
  return { ...base, evaluatedPolicies };
}

/**
 * A denial for a rule that is malformed or checks nothing. Such a rule must never grant,
 * and it is refused before evaluation so a `not` around it cannot turn it into a grant.
 */
function invalidRule(problems: string[], policies: string[] = []): AuthoritiesResult {
  return {
    granted: false,
    deniedBy: `invalid authorities rule: ${problems.join('; ')}`,
    evaluatedPolicies: policies,
  };
}

/**
 * The undecided result of a guard or a custom evaluator while a list of the caller can't be read, undefined otherwise.
 * Which lists the server's own code reads is not known, so it is not called with one that says less than its source.
 */
function undecidedOwnCode(path: string, ctx: AuthoritiesEvaluationContext): AuthoritiesResult | undefined {
  const unreadable = ctx.user.unreadable?.[0];
  if (unreadable === undefined) return undefined;
  return {
    granted: false,
    unresolved: true,
    deniedBy: `${path}: could not be checked: ${unreadableList(unreadable, ctx)}`,
    denial: { kind: 'custom', path },
    evaluatedPolicies: [path],
  };
}

/** The names a rule gives under `custom`, in the rule itself and in its `allOf`, `anyOf` and `not`. */
function customEvaluatorNames(rule: unknown, seen = new Set<unknown>()): string[] {
  if (typeof rule !== 'object' || rule === null || Array.isArray(rule) || seen.has(rule)) return [];
  seen.add(rule);
  const { custom, allOf, anyOf, not } = rule as AuthoritiesPolicyMetadata;
  const nested = [...(Array.isArray(allOf) ? allOf : []), ...(Array.isArray(anyOf) ? anyOf : []), not];
  return [
    ...(typeof custom === 'object' && custom !== null ? Object.keys(custom) : []),
    ...nested.flatMap((inner) => customEvaluatorNames(inner, seen)),
  ];
}

/** Whether a rule checks relationships, in itself or in its `allOf`, `anyOf` and `not`. */
function checksRelationships(rule: unknown, seen = new Set<unknown>()): boolean {
  if (typeof rule !== 'object' || rule === null || Array.isArray(rule) || seen.has(rule)) return false;
  seen.add(rule);
  const { relationships, allOf, anyOf, not } = rule as AuthoritiesPolicyMetadata;
  if (relationships !== undefined) return true;
  const nested = [...(Array.isArray(allOf) ? allOf : []), ...(Array.isArray(anyOf) ? anyOf : []), not];
  return nested.some((inner) => checksRelationships(inner, seen));
}

/** AND in order: a plain denial stops; an unresolved one is reported only if nothing after it denies. */
async function evaluateEvery<T>(
  items: T[],
  evaluateItem: (item: T) => Promise<AuthoritiesResult>,
  evaluatedPolicies: string[] = [],
): Promise<AuthoritiesResult> {
  let unresolved: AuthoritiesResult | undefined;
  for (const item of items) {
    const result = await evaluateItem(item);
    evaluatedPolicies.push(...result.evaluatedPolicies);
    if (result.granted) continue;
    if (!result.unresolved) return { ...result, evaluatedPolicies };
    unresolved ??= result;
  }
  return unresolved ? { ...unresolved, evaluatedPolicies } : { granted: true, evaluatedPolicies };
}

/**
 * The main evaluation engine.
 *
 * Usage:
 * ```typescript
 * const engine = new AuthoritiesEngine(profileRegistry, evaluatorRegistry);
 * const result = await engine.evaluate(authorities, ctx);
 * if (!result.granted) throw new AuthorityDeniedError({ ... });
 * ```
 */
export class AuthoritiesEngine {
  /** Problems found per rule object, so a rule is validated once however often it is evaluated. */
  private readonly ruleProblems = new WeakMap<object, string[]>();

  constructor(
    private readonly profiles: AuthoritiesProfileRegistry,
    private readonly evaluators: AuthoritiesEvaluatorRegistry,
  ) {}

  /**
   * Problems with an `authorities` value declared on an entry (see {@link findAuthoritiesRuleProblems}),
   * each profile name it uses that no registered profile has, and each custom evaluator it names that
   * is not registered. The server reports them when it starts; {@link evaluate} denies such a value.
   */
  findRuleProblems(authorities: unknown): string[] {
    const problems = findAuthoritiesRuleProblems(authorities);
    if (problems.length > 0) return problems;
    const names = typeof authorities === 'string' ? [authorities] : Array.isArray(authorities) ? authorities : [];
    return [
      ...names
        .filter((name): name is string => typeof name === 'string' && !this.profiles.has(name))
        .map((name) => `names an unknown profile "${name}"`),
      ...this.unknownEvaluatorProblems(authorities),
    ];
  }

  /**
   * Problems with every registered profile's rule (see {@link findAuthoritiesRuleProblems}), and each
   * custom evaluator a profile names that is not registered. The server reports them when it starts.
   */
  findProfileProblems(): string[] {
    return Object.entries(this.profiles.getAll()).flatMap(([name, policy]) => {
      const problems = findAuthoritiesProfileProblems(name, policy);
      if (problems.length > 0) return problems;
      return this.unknownEvaluatorProblems(policy).map((problem) => `profile "${name}": ${problem}`);
    });
  }

  /** The registered profiles whose rule checks relationships, at any depth. */
  profilesCheckingRelationships(): string[] {
    return Object.entries(this.profiles.getAll())
      .filter(([, policy]) => checksRelationships(policy))
      .map(([name]) => name);
  }

  /** Whether an entry's rule object checks relationships, at any depth (a profile it names is not looked into). */
  ruleChecksRelationships(authorities: unknown): boolean {
    return checksRelationships(authorities);
  }

  /** A problem for each custom evaluator a rule names, at any depth, that is not registered. */
  private unknownEvaluatorProblems(rule: unknown): string[] {
    return [...new Set(customEvaluatorNames(rule))]
      .filter((name) => !this.evaluators.has(name))
      .map((name) => `names an unknown custom evaluator "${name}" (register it in authorities.evaluators)`);
  }

  /**
   * Evaluate an AuthoritiesMetadata value (string, string[], or policy object).
   *
   * A value that is malformed or checks nothing (see {@link findAuthoritiesRuleProblems}) is denied.
   */
  async evaluate(authorities: AuthoritiesMetadata, ctx: AuthoritiesEvaluationContext): Promise<AuthoritiesResult> {
    const problems = this.problemsOf(authorities, findAuthoritiesRuleProblems);
    if (problems.length > 0) return invalidRule(problems);

    // String → single profile lookup
    if (typeof authorities === 'string') {
      return this.evaluateProfile(authorities, ctx);
    }

    // String array → evaluate each profile as AND
    if (Array.isArray(authorities)) {
      return this.evaluateProfileArray(authorities as string[], ctx);
    }

    // Policy object → evaluate inline
    return this.evaluatePolicy(authorities, ctx);
  }

  /**
   * Resolve and evaluate a single named profile.
   */
  private async evaluateProfile(name: string, ctx: AuthoritiesEvaluationContext): Promise<AuthoritiesResult> {
    const policy = this.profiles.resolve(name);
    if (!policy) {
      return {
        granted: false,
        deniedBy: `profile '${name}' is not registered`,
        evaluatedPolicies: [`profile:${name}`],
      };
    }

    const problems = this.problemsOf(policy, (rule) => findAuthoritiesProfileProblems(name, rule));
    if (problems.length > 0) return invalidRule(problems, [`profile:${name}`]);

    const result = await this.evaluatePolicy(policy, ctx);
    if (!result.granted) {
      return {
        ...result,
        deniedBy: `profile:${name}: ${result.deniedBy}`,
        evaluatedPolicies: [`profile:${name}`, ...result.evaluatedPolicies],
      };
    }

    return mergeResult(result, { granted: true, evaluatedPolicies: [`profile:${name}`] });
  }

  /** Validate a rule, reusing the result for a rule object seen before. */
  private problemsOf(rule: unknown, find: (rule: unknown) => string[]): string[] {
    if (typeof rule !== 'object' || rule === null) return find(rule);
    let problems = this.ruleProblems.get(rule);
    if (!problems) {
      problems = find(rule);
      this.ruleProblems.set(rule, problems);
    }
    return problems;
  }

  /**
   * Evaluate an array of profile names (AND semantics).
   */
  private async evaluateProfileArray(names: string[], ctx: AuthoritiesEvaluationContext): Promise<AuthoritiesResult> {
    return evaluateEvery(names, (name) => this.evaluateProfile(name, ctx));
  }

  /**
   * Evaluate an inline policy object.
   */
  private async evaluatePolicy(
    policy: AuthoritiesPolicyMetadata,
    ctx: AuthoritiesEvaluationContext,
  ): Promise<AuthoritiesResult> {
    const operator = policy.operator ?? 'AND';

    // Each field of the rule, in the order its results are combined
    const { roles, permissions, attributes, relationships, custom, guards, allOf, anyOf, not } = policy;
    const checks: Array<() => AuthoritiesResult | Promise<AuthoritiesResult>> = [];
    if (roles) checks.push(() => evaluateRbacRoles(roles, ctx));
    if (permissions) checks.push(() => evaluateRbacPermissions(permissions, ctx));
    if (attributes) checks.push(() => evaluateAbac(attributes, ctx));
    if (relationships) checks.push(() => evaluateRebac(relationships, ctx));
    if (custom) checks.push(() => this.evaluateCustom(custom, ctx));
    if (guards && guards.length > 0) checks.push(() => this.evaluateGuards(guards, ctx));

    // Combinators
    if (allOf) checks.push(() => this.evaluateAllOf(allOf, ctx));
    if (anyOf) checks.push(() => this.evaluateAnyOf(anyOf, ctx));
    if (not) checks.push(() => this.evaluateNot(not, ctx));

    const results: AuthoritiesResult[] = [];
    for (const check of checks) {
      const result = await check();
      results.push(result);
      // Under AND, a field that refuses the caller decides the rule: the fields after it (a guard, a
      // relationship lookup, a custom evaluator) are not run for a caller already refused. It is the
      // denial combineResults reports, since every field before it granted or was unresolved.
      if (operator === 'AND' && !result.granted && !result.unresolved) break;
    }

    // A rule that checks nothing never grants (evaluate() refuses it before it gets here).
    if (results.length === 0) {
      return invalidRule(['checks nothing']);
    }

    // Combine with operator
    return this.combineResults(results, operator);
  }

  /**
   * Combine results with AND or OR semantics.
   */
  private combineResults(results: AuthoritiesResult[], operator: 'AND' | 'OR'): AuthoritiesResult {
    const allPolicies = results.flatMap((r) => r.evaluatedPolicies);

    if (operator === 'AND') {
      const denied = results.find((r) => !r.granted && !r.unresolved) ?? results.find((r) => !r.granted);
      if (denied) {
        return { ...denied, evaluatedPolicies: allPolicies };
      }
      return { granted: true, evaluatedPolicies: allPolicies };
    }

    // OR: at least one must pass
    const anyGranted = results.some((r) => r.granted);
    if (anyGranted) {
      return { granted: true, evaluatedPolicies: allPolicies };
    }

    // All denied — an unresolved denial keeps the result unresolved, else report the first denial
    const unresolved = results.find((r) => r.unresolved);
    const reported = unresolved ?? results.find((r) => !r.granted);
    return {
      granted: false,
      ...(unresolved && { unresolved: true }),
      deniedBy: reported?.deniedBy ?? 'all policies denied (OR)',
      evaluatedPolicies: allPolicies,
    };
  }

  /**
   * Evaluate custom evaluators. Each is undecided, and not called, while a list of the caller can't be read.
   */
  private async evaluateCustom(
    custom: Record<string, unknown>,
    ctx: AuthoritiesEvaluationContext,
  ): Promise<AuthoritiesResult> {
    return evaluateEvery(Object.entries(custom), async ([name, config]) => {
      const evaluator = this.evaluators.get(name);
      if (!evaluator) {
        return {
          granted: false,
          unresolved: true,
          deniedBy: `custom evaluator '${name}' is not registered (add it to authorities.evaluators)`,
          evaluatedPolicies: [`custom.${name}`],
        };
      }
      const undecided = undecidedOwnCode(`custom.${name}`, ctx);
      if (undecided) return undecided;
      const result = await evaluator.evaluate(config, ctx);
      if ((result.granted as unknown) === undefined || (result.granted as unknown) === null) {
        return {
          ...result,
          granted: false,
          unresolved: true,
          deniedBy: result.deniedBy ?? `custom evaluator '${name}' gave no answer (\`granted\` is not set)`,
          evaluatedPolicies: [`custom.${name}`, ...result.evaluatedPolicies],
        };
      }
      return { ...result, evaluatedPolicies: [`custom.${name}`, ...result.evaluatedPolicies] };
    });
  }

  /**
   * Evaluate async guard functions in sequence.
   * Only `true` grants. A string is the denial message; anything else (`false`, but also
   * `undefined` from a guard that forgot to return, `null`, `0` or an object) denies. `false` and a string are the
   * guard's answers; anything else is none, so it denies under `not` too. No guard is called while a list of the caller
   * can't be read, which leaves the rule undecided.
   */
  private async evaluateGuards(
    guards: AuthorityGuardFn[],
    ctx: AuthoritiesEvaluationContext,
  ): Promise<AuthoritiesResult> {
    const undecided = undecidedOwnCode('guards', ctx);
    if (undecided) return undecided;
    for (let i = 0; i < guards.length; i++) {
      const guard = guards[i];
      const result: unknown = await guard(ctx);
      if (result !== true) {
        const denialMessage =
          typeof result === 'string'
            ? result
            : result === false
              ? `guard[${i}] denied`
              : `guard[${i}] did not return true (returned ${result === null ? 'null' : typeof result})`;
        return {
          granted: false,
          ...(result !== false && typeof result !== 'string' && { unresolved: true }),
          deniedBy: `guards[${i}]: ${denialMessage}`,
          denial: { kind: 'custom', path: `guards[${i}]` },
          evaluatedPolicies: ['guards'],
        };
      }
    }
    return { granted: true, evaluatedPolicies: ['guards'] };
  }

  /**
   * allOf combinator — all nested policies must pass.
   */
  private async evaluateAllOf(
    policies: AuthoritiesPolicyMetadata[],
    ctx: AuthoritiesEvaluationContext,
  ): Promise<AuthoritiesResult> {
    return evaluateEvery(policies, (policy) => this.evaluatePolicy(policy, ctx), ['allOf']);
  }

  /**
   * anyOf combinator — at least one nested policy must pass.
   */
  private async evaluateAnyOf(
    policies: AuthoritiesPolicyMetadata[],
    ctx: AuthoritiesEvaluationContext,
  ): Promise<AuthoritiesResult> {
    const allPolicies: string[] = ['anyOf'];
    let lastDenied: AuthoritiesResult | undefined;
    let unresolved: AuthoritiesResult | undefined;

    for (const policy of policies) {
      const result = await this.evaluatePolicy(policy, ctx);
      allPolicies.push(...result.evaluatedPolicies);
      if (result.granted) {
        return { granted: true, evaluatedPolicies: allPolicies };
      }
      lastDenied = result;
      if (result.unresolved) unresolved ??= result;
    }

    const reported = unresolved ?? lastDenied;
    return {
      granted: false,
      ...(unresolved && { unresolved: true }),
      deniedBy: reported?.deniedBy ?? 'no policies in anyOf',
      denial: reported?.denial ?? { kind: 'anyOf', path: 'anyOf' },
      evaluatedPolicies: allPolicies,
    };
  }

  /**
   * not combinator — inverts the nested policy result; an unresolved denial stays a denial.
   */
  private async evaluateNot(
    policy: AuthoritiesPolicyMetadata,
    ctx: AuthoritiesEvaluationContext,
  ): Promise<AuthoritiesResult> {
    const result = await this.evaluatePolicy(policy, ctx);
    if (!result.granted && result.unresolved) {
      return { ...result, evaluatedPolicies: ['not', ...result.evaluatedPolicies] };
    }

    return {
      granted: !result.granted,
      deniedBy: result.granted ? 'not: inner policy was granted (negated to denied)' : undefined,
      denial: result.granted ? { kind: 'not', path: 'not' } : undefined,
      evaluatedPolicies: ['not', ...result.evaluatedPolicies],
    };
  }

  /**
   * The policy a profile name stands for when `evaluate()` is given that name, or `undefined`
   * when no such profile is registered. Lets callers inspect a named rule without evaluating it.
   */
  resolveProfile(name: string): AuthoritiesPolicyMetadata | undefined {
    return this.profiles.resolve(name);
  }
}
