/**
 * Built-in Authority Evaluators
 *
 * Pure functions for evaluating RBAC, ABAC, and ReBAC policies.
 */

import { createSafeRegExp, matchLimitCheck, safeTest } from '@frontmcp/utils';

import { isAnonymousSubject, isPathBlocked, noopRelationshipResolver, resolveDotPath } from './authorities.context';
import type {
  AbacCondition,
  AbacOperator,
  AbacPolicy,
  AuthoritiesEvaluationContext,
  AuthoritiesResult,
  ListField,
  RbacPermissionsPolicy,
  RbacRolesPolicy,
  RebacPolicy,
  ResourceIdRef,
} from './authorities.types';

// ============================================
// RBAC Evaluators
// ============================================

/** Why no rule can decide on this list of the caller, or undefined when rules can. */
export function unreadableList(field: ListField, ctx: AuthoritiesEvaluationContext): string | undefined {
  return ctx.user.unreadable?.includes(field) ? `what gives the ${field} can't be read as a list of names` : undefined;
}

function undecidedList(field: ListField, reason: string): AuthoritiesResult {
  return {
    granted: false,
    unresolved: true,
    deniedBy: `${field}: could not be checked: ${reason}`,
    denial: { kind: field, path: field },
    evaluatedPolicies: [field],
  };
}

/**
 * Evaluate RBAC roles policy against user roles.
 */
export function evaluateRbacRoles(policy: RbacRolesPolicy, ctx: AuthoritiesEvaluationContext): AuthoritiesResult {
  const unreadable = unreadableList('roles', ctx);
  if (unreadable) return undecidedList('roles', unreadable);
  const userRoles = ctx.user.roles;

  if (policy.all) {
    const missing = policy.all.filter((r) => !userRoles.includes(r));
    if (missing.length > 0) {
      return {
        granted: false,
        deniedBy: `roles.all: missing ${missing.map((r) => `'${r}'`).join(', ')}`,
        denial: { kind: 'roles', path: 'roles.all', missing },
        evaluatedPolicies: ['roles.all'],
      };
    }
  }

  if (policy.any) {
    const hasAny = policy.any.some((r) => userRoles.includes(r));
    if (!hasAny) {
      return {
        granted: false,
        deniedBy: `roles.any: user has none of ${policy.any.map((r) => `'${r}'`).join(', ')}`,
        denial: { kind: 'roles', path: 'roles.any', missing: policy.any },
        evaluatedPolicies: ['roles.any'],
      };
    }
  }

  return { granted: true, evaluatedPolicies: ['roles'] };
}

/**
 * Evaluate RBAC permissions policy against user permissions.
 */
export function evaluateRbacPermissions(
  policy: RbacPermissionsPolicy,
  ctx: AuthoritiesEvaluationContext,
): AuthoritiesResult {
  const unreadable = unreadableList('permissions', ctx);
  if (unreadable) return undecidedList('permissions', unreadable);
  const userPerms = ctx.user.permissions;

  if (policy.all) {
    const missing = policy.all.filter((p) => !userPerms.includes(p));
    if (missing.length > 0) {
      return {
        granted: false,
        deniedBy: `permissions.all: missing ${missing.map((p) => `'${p}'`).join(', ')}`,
        denial: { kind: 'permissions', path: 'permissions.all', missing },
        evaluatedPolicies: ['permissions.all'],
      };
    }
  }

  if (policy.any) {
    const hasAny = policy.any.some((p) => userPerms.includes(p));
    if (!hasAny) {
      return {
        granted: false,
        deniedBy: `permissions.any: user has none of ${policy.any.map((p) => `'${p}'`).join(', ')}`,
        denial: { kind: 'permissions', path: 'permissions.any', missing: policy.any },
        evaluatedPolicies: ['permissions.any'],
      };
    }
  }

  return { granted: true, evaluatedPolicies: ['permissions'] };
}

// ============================================
// ABAC Evaluators
// ============================================

/**
 * Build a flat context envelope for dot-path resolution.
 */
function buildContextEnvelope(ctx: AuthoritiesEvaluationContext): Record<string, unknown> {
  return {
    user: ctx.user,
    claims: ctx.user.claims,
    input: ctx.input,
    env: ctx.env,
  };
}

/** Whether there is nothing to compare: the value is absent, null, an empty text or an empty list. */
export function isMissing(value: unknown): boolean {
  return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
}

/**
 * Resolve a value that may be a literal or a DynamicValueRef. A reference to a missing value resolves to undefined;
 * a literal is what the rule says, `null` and an empty text included.
 */
function resolveValue(value: unknown, ctx: AuthoritiesEvaluationContext): unknown {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if ('fromInput' in obj && typeof obj['fromInput'] === 'string') {
      return presentOrUndefined(ctx.input[obj['fromInput']]);
    }
    if ('fromClaims' in obj && typeof obj['fromClaims'] === 'string') {
      return presentOrUndefined(resolveDotPath(ctx.user.claims, obj['fromClaims']));
    }
  }
  return value;
}

function presentOrUndefined(value: unknown): unknown {
  return isMissing(value) ? undefined : value;
}

/** How a denial names the input field or claim that a missing expected value refers to. */
function describeMissingValue(value: unknown): string {
  const reference = (value ?? {}) as Record<string, unknown>;
  if (typeof reference['fromInput'] === 'string') return `input '${reference['fromInput']}'`;
  if (typeof reference['fromClaims'] === 'string') return `claim '${reference['fromClaims']}'`;
  return 'the value';
}

const MAX_PATTERN_LENGTH = 256;
const MAX_MATCHED_LENGTH = 10_000;

/** The expression of a `matches` check, or why the check cannot run on this value in bounded time. */
function expressionFor(actual: unknown, pattern: string): RegExp | string {
  if (pattern.length > MAX_PATTERN_LENGTH) return `the pattern is longer than ${MAX_PATTERN_LENGTH} characters`;
  // It runs without flags, so it is analyzed without them
  const expression = createSafeRegExp(pattern, '');
  if (!expression) {
    return 'the pattern is not a valid regular expression, or its matching time can grow very fast with the value';
  }
  if (typeof actual === 'string' && actual.length > MAX_MATCHED_LENGTH) {
    return `the value is longer than ${MAX_MATCHED_LENGTH} characters`;
  }
  if (matchLimitCheck({ pattern })?.(actual)) return 'the pattern can take too long to match the value';
  return expression;
}

/** Why a `matches` check cannot run on these values in bounded time, or undefined when it can. */
export function unmatchableReason(actual: unknown, pattern: unknown): string | undefined {
  if (typeof pattern !== 'string') return undefined;
  const expression = expressionFor(actual, pattern);
  return typeof expression === 'string' ? expression : undefined;
}

/** What a value is to a comparison; the scalar kinds are compared within their kind, and never converted. */
function kindOf(value: unknown): string {
  if (Array.isArray(value)) return 'list';
  if (typeof value === 'string') return 'text';
  if (typeof value === 'number') return Number.isFinite(value) ? 'number' : 'number that is not finite';
  return value === null ? 'null' : typeof value;
}

const SCALAR_KINDS: ReadonlySet<string> = new Set(['text', 'number', 'boolean', 'bigint']);

function isScalar(value: unknown): boolean {
  return SCALAR_KINDS.has(kindOf(value));
}

/** The outcome of a comparison; `undefined` when the operator does not compare these two values. */
type Comparison = (actual: unknown, expected: unknown) => boolean | undefined;

/** Two scalars of one kind. A rule's own `null` equals no value that is there. */
const isEqual: Comparison = (actual, expected) => {
  if (expected === null) return false;
  return isScalar(actual) && kindOf(actual) === kindOf(expected) ? actual === expected : undefined;
};

/**
 * A scalar and a list. It is not in the list only when the list has another item of its kind, no item that reads the
 * same in another kind (`7` and `'7'`), and nothing but scalars.
 */
function isItemOf(item: unknown, list: unknown): boolean | undefined {
  if (!isScalar(item) || !Array.isArray(list)) return undefined;
  if (list.includes(item)) return true;
  const isOutside =
    list.every((other) => isScalar(other) && String(other) !== String(item)) &&
    list.some((other) => kindOf(other) === kindOf(item));
  return isOutside ? false : undefined;
}

/** Two finite numbers: a numeric text is a text. */
function ordered(holds: (actual: number, expected: number) => boolean): Comparison {
  return (actual, expected) =>
    Number.isFinite(actual) && Number.isFinite(expected) ? holds(actual as number, expected as number) : undefined;
}

function texts(holds: (actual: string, expected: string) => boolean | undefined): Comparison {
  return (actual, expected) =>
    typeof actual === 'string' && typeof expected === 'string' ? holds(actual, expected) : undefined;
}

const containsText = texts((actual, expected) => actual.includes(expected));

/** The operators that are the opposite of another one: undecided whenever that one is. */
const OPPOSITES = { neq: 'eq', notIn: 'in' } as const satisfies Partial<Record<AbacOperator, AbacOperator>>;

const COMPARISONS: Record<Exclude<AbacOperator, keyof typeof OPPOSITES>, Comparison> = {
  eq: isEqual,
  in: isItemOf,
  gt: ordered((actual, expected) => actual > expected),
  gte: ordered((actual, expected) => actual >= expected),
  lt: ordered((actual, expected) => actual < expected),
  lte: ordered((actual, expected) => actual <= expected),
  contains: (actual, expected) => (Array.isArray(actual) ? isItemOf(expected, actual) : containsText(actual, expected)),
  startsWith: texts((actual, expected) => actual.startsWith(expected)),
  endsWith: texts((actual, expected) => actual.endsWith(expected)),
  matches: texts((actual, pattern) => {
    const expression = expressionFor(actual, pattern);
    if (typeof expression === 'string') return undefined;
    return safeTest(expression, actual, { maxInputLength: MAX_MATCHED_LENGTH }) ?? undefined;
  }),
  exists: (actual, expected) =>
    typeof expected === 'boolean' ? (actual !== undefined && actual !== null) === expected : undefined,
  empty: (actual, expected) => (typeof expected === 'boolean' ? isMissing(actual) === expected : undefined),
};

function isOpposite(op: AbacOperator): op is keyof typeof OPPOSITES {
  return op in OPPOSITES;
}

function compare(actual: unknown, op: AbacOperator, expected: unknown): boolean | undefined {
  if (!isOpposite(op)) return COMPARISONS[op]?.(actual, expected);
  const outcome = COMPARISONS[OPPOSITES[op]](actual, expected);
  return outcome === undefined ? undefined : !outcome;
}

/**
 * The one place that decides a condition: true, false, or why it is undecided. It is undecided when a side has nothing
 * to compare, when it is a list nobody can read, and when {@link compare} has no outcome for the two values, which is
 * what an operator answers for every pair it does not name. An undecided condition is an unresolved denial. `empty` asks
 * whether there is something to compare, so it decides whatever `path` reads, but for a path that `isBlocked` (see
 * {@link isUnreadable}).
 *
 * Rules combine the three outcomes so: false wins in `allOf`, true wins in `anyOf`, both are undecided otherwise, and
 * `not` swaps true and false and keeps an undecided one.
 */
function decide(
  { path, op, value }: AbacCondition,
  actual: unknown,
  expected: unknown,
  isBlocked: boolean,
  ctx: AuthoritiesEvaluationContext,
): boolean | { undecided: string } {
  if (expected === undefined) return { undecided: `${describeMissingValue(value)} is missing` };
  const list = LIST_FIELDS.find((field) => path === `user.${field}` || path.startsWith(`user.${field}.`));
  const unreadable = list && unreadableList(list, ctx);
  if (unreadable) return { undecided: unreadable };
  if (ctx.user.isEmailUnverified && EMAIL_PATHS.has(path)) return { undecided: 'nobody verified this email' };
  if (isBlocked) return { undecided: 'a value on the way to it is no object' };
  if (op !== 'empty' && isMissing(actual)) {
    // A listing has no arguments yet, so nothing equals one: the rule is asked again, with them, on each use
    if (ctx.argumentsPending && isInputPath(path) && op !== 'exists') return isOpposite(op);
    const isAbsent = actual === undefined || actual === null;
    // `exists` decides on an absent value, which is what it asks about; an empty one is neither there nor left out
    if (!isAbsent) return { undecided: 'it is empty' };
    if (op !== 'exists') return { undecided: 'it is missing' };
  }
  const outcome = compare(actual, op, expected);
  if (outcome !== undefined) return outcome;
  const unmatchable = op === 'matches' && typeof actual === 'string' ? unmatchableReason(actual, expected) : undefined;
  return {
    undecided: unmatchable ?? `'${op}' does not compare ${describeKind(actual)} with ${describeKind(expected)}`,
  };
}

function isInputPath(path: string): boolean {
  return path === 'input' || path.startsWith('input.');
}

/**
 * Whether a path that reads nothing stops at a value of the caller's token, or another the server was given, in a shape
 * that holds nothing. An argument has the shapes its schema allows: where that is a text, a text is a whole value, and a
 * member of it is missing.
 */
function isUnreadable(envelope: Record<string, unknown>, path: string): boolean {
  return !isInputPath(path) && isPathBlocked(envelope, path);
}

/** The kind of a value for a denial, with the kinds of the items of a list. */
function describeKind(value: unknown): string {
  return Array.isArray(value) ? `list (${[...new Set(value.map(kindOf))].join(', ')})` : kindOf(value);
}

/** Where a condition reads the email of the caller's token. */
const EMAIL_PATHS: ReadonlySet<string> = new Set(['claims.email', 'user.claims.email']);

const LIST_FIELDS: readonly ListField[] = ['roles', 'permissions'];

const REDACTED_ENV_VALUE = '[redacted]';

/** A value read from `env.*` stays out of a denial: denials reach the client, environment variables may be secrets. */
function reportableActual(path: string, actual: unknown): unknown {
  return path === 'env' || path.startsWith('env.') ? REDACTED_ENV_VALUE : actual;
}

/** The denial of one condition, or undefined when it holds. */
function denialOf(
  condition: AbacCondition,
  policyPath: 'attributes.match' | 'attributes.conditions',
  denialPath: string,
  ctx: AuthoritiesEvaluationContext,
): AuthoritiesResult | undefined {
  const { path, op } = condition;
  const envelope = buildContextEnvelope(ctx);
  const actual = resolveDotPath(envelope, path);
  const expected = resolveValue(condition.value, ctx);
  const outcome = decide(condition, actual, expected, actual === undefined && isUnreadable(envelope, path), ctx);
  if (outcome === true) return undefined;

  const reported = reportableActual(path, actual);
  const denied = (reason: string): AuthoritiesResult => ({
    granted: false,
    deniedBy: `${policyPath}: '${path}' ${reason}`,
    denial: { kind: 'attributes', path: denialPath, ...(expected !== undefined && { expected }), actual: reported },
    evaluatedPolicies: [policyPath],
  });
  if (outcome !== false) return { ...denied(`could not be checked: ${outcome.undecided}`), unresolved: true };
  return policyPath === 'attributes.match'
    ? denied(`expected '${String(expected)}' but got '${String(reported)}'`)
    : denied(`failed '${op}' check against '${String(expected)}'`);
}

/**
 * Evaluate ABAC policy: `match` (simple equality checks), then `conditions`. All must hold. A condition that fails is
 * reported before one that could not be checked.
 */
export function evaluateAbac(policy: AbacPolicy, ctx: AuthoritiesEvaluationContext): AuthoritiesResult {
  const checks = [
    ...Object.entries(policy.match ?? {}).map(
      ([path, value]) =>
        () =>
          denialOf({ path, op: 'eq', value }, 'attributes.match', 'attributes.match', ctx),
    ),
    ...(policy.conditions ?? []).map(
      (condition, i) => () => denialOf(condition, 'attributes.conditions', `attributes.conditions[${i}]`, ctx),
    ),
  ];

  let unresolved: AuthoritiesResult | undefined;
  for (const check of checks) {
    const denial = check();
    if (denial && !denial.unresolved) return denial;
    unresolved ??= denial;
  }
  return unresolved ?? { granted: true, evaluatedPolicies: ['attributes'] };
}

// ============================================
// ReBAC Evaluator
// ============================================

/**
 * Resolve a ResourceIdRef to a concrete string; undefined when the reference gives none, or an empty one.
 */
export function resolveResourceId(ref: ResourceIdRef, ctx: AuthoritiesEvaluationContext): string | undefined {
  if (typeof ref === 'string') return ref;

  if ('fromInput' in ref) {
    const val = ctx.input[ref.fromInput];
    return typeof val === 'string' && val !== '' ? val : undefined;
  }

  if ('fromClaims' in ref) {
    const val = resolveDotPath(ctx.user.claims, ref.fromClaims);
    return typeof val === 'string' && val !== '' ? val : undefined;
  }

  return undefined;
}

/**
 * Evaluate a single ReBAC policy.
 */
async function evaluateSingleRebac(policy: RebacPolicy, ctx: AuthoritiesEvaluationContext): Promise<AuthoritiesResult> {
  const userSub = ctx.user.sub;
  if (userSub === undefined || isAnonymousSubject(userSub)) {
    return {
      granted: false,
      unresolved: true,
      deniedBy: `relationships: an anonymous caller cannot be '${policy.type}' of ${policy.resource}`,
      denial: { kind: 'relationships', path: 'user.sub', expected: 'a signed-in caller', actual: undefined },
      evaluatedPolicies: ['relationships'],
    };
  }
  if (ctx.relationships === noopRelationshipResolver) {
    return {
      granted: false,
      unresolved: true,
      deniedBy:
        `relationships: '${policy.type}' of ${policy.resource} could not be checked: ` +
        'no relationship resolver is configured (set authorities.relationshipResolver)',
      denial: { kind: 'relationships', path: 'relationships', expected: `${policy.type}:${policy.resource}` },
      evaluatedPolicies: ['relationships'],
    };
  }
  const resourceId = resolveResourceId(policy.resourceId, ctx);
  if (resourceId === undefined) {
    return {
      granted: false,
      unresolved: true,
      deniedBy: `relationships: could not resolve resourceId for ${policy.resource}`,
      denial: {
        kind: 'relationships',
        path: 'relationships',
        expected: `${policy.resource}:resourceId`,
        actual: undefined,
      },
      evaluatedPolicies: ['relationships'],
    };
  }

  // The resolver is the server's own code and gets the context: it is not called with a list that says less than its source
  const unreadable = ctx.user.unreadable?.[0];
  if (unreadable !== undefined) {
    return {
      granted: false,
      unresolved: true,
      deniedBy:
        `relationships: '${policy.type}' of ${policy.resource}:${resourceId} could not be checked: ` +
        unreadableList(unreadable, ctx),
      denial: {
        kind: 'relationships',
        path: 'relationships',
        expected: `${policy.type}:${policy.resource}:${resourceId}`,
      },
      evaluatedPolicies: ['relationships'],
    };
  }

  const hasRelationship: unknown = await ctx.relationships.check(
    policy.type,
    policy.resource,
    resourceId,
    userSub,
    ctx,
  );

  if (hasRelationship === undefined || hasRelationship === null) {
    return {
      granted: false,
      unresolved: true,
      deniedBy:
        `relationships: '${policy.type}' of ${policy.resource}:${resourceId} could not be checked: ` +
        'the relationship resolver gave no answer',
      denial: {
        kind: 'relationships',
        path: 'relationships',
        expected: `${policy.type}:${policy.resource}:${resourceId}`,
      },
      evaluatedPolicies: ['relationships'],
    };
  }

  if (!hasRelationship) {
    return {
      granted: false,
      deniedBy: `relationships: user '${userSub}' is not '${policy.type}' of ${policy.resource}:${resourceId}`,
      denial: {
        kind: 'relationships',
        path: 'relationships',
        expected: `${policy.type}:${policy.resource}:${resourceId}`,
      },
      evaluatedPolicies: ['relationships'],
    };
  }

  return { granted: true, evaluatedPolicies: ['relationships'] };
}

/**
 * Evaluate ReBAC policy (single or array).
 * Multiple policies are AND-ed (all relationships must hold).
 */
export async function evaluateRebac(
  policy: RebacPolicy | RebacPolicy[],
  ctx: AuthoritiesEvaluationContext,
): Promise<AuthoritiesResult> {
  const policies = Array.isArray(policy) ? policy : [policy];
  let unresolved: AuthoritiesResult | undefined;

  for (const p of policies) {
    const result = await evaluateSingleRebac(p, ctx);
    if (result.granted) continue;
    if (!result.unresolved) return result;
    unresolved ??= result;
  }

  return unresolved ?? { granted: true, evaluatedPolicies: ['relationships'] };
}
