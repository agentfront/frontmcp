/**
 * Which conditions of a rule refuse a caller, or a call, for having no value.
 *
 * A rule that leaves someone out by a value (`neq`, `notIn`, `not`) admits who has another value. Who has none is
 * refused, since the condition cannot be decided, unless the rule says what they get with `empty` or `exists`. The
 * server names the rules that don't say it when it starts, so that their author can.
 */

import type { AbacCondition, AbacOperator, AuthoritiesPolicyMetadata } from './authorities.types';

/** A condition that refuses for having no value. */
export interface ConditionNeedingValue {
  /** Where the condition is in the rule: `anyOf[1].not.attributes.conditions[0]`. */
  at: string;
  /** What it reads: `claims.status`. */
  path: string;
  /** Its operator; `match` compares with `eq`. */
  op: AbacOperator;
}

/** `reads` is the path by its one name: `user.claims.status` and `claims.status` read the same value. */
type LocatedCondition = AbacCondition & ConditionNeedingValue & { reads: string };

const nameOf = (path: string) => path.replace(/^user\.claims(?=\.|$)/, 'claims');

/**
 * An outcome of a rule for one missing value: whether it would hold if that counted as one more value (`counted`), and
 * whether it holds (`holds`, undefined when it is undecided).
 */
interface Outcome {
  counted: boolean;
  holds: boolean | undefined;
}

/** The outcomes a part of a rule can have, whatever its other values are: at most the six that differ. */
type Outcomes = Outcome[];

/** A part that does not read the missing value: it holds or it doesn't. */
const EITHER: Outcomes = [
  { counted: true, holds: true },
  { counted: false, holds: false },
];

const negated = (value: boolean | undefined) => (value === undefined ? undefined : !value);

function both(left: boolean | undefined, right: boolean | undefined): boolean | undefined {
  if (left === false || right === false) return false;
  return left === undefined || right === undefined ? undefined : true;
}

const not = (outcomes: Outcomes): Outcomes =>
  outcomes.map(({ counted, holds }) => ({ counted: !counted, holds: negated(holds) }));

/** Every pair of the parts' outcomes under AND, each outcome once. */
function allHold(parts: Outcomes[]): Outcomes {
  return parts.reduce<Outcomes>(
    (combined, part) => {
      const next = new Map<string, Outcome>();
      for (const left of combined) {
        for (const right of part) {
          const outcome = { counted: left.counted && right.counted, holds: both(left.holds, right.holds) };
          next.set(`${outcome.counted} ${outcome.holds}`, outcome);
        }
      }
      return [...next.values()];
    },
    [{ counted: true, holds: true }],
  );
}

const anyHolds = (parts: Outcomes[]): Outcomes => not(allHold(parts.map(not)));

function conditionsOf(rule: AuthoritiesPolicyMetadata, at: string): LocatedCondition[] {
  const { match, conditions } = rule.attributes ?? {};
  return [
    ...Object.entries(match ?? {}).map(([path, value]) => ({
      at: `${at}attributes.match`,
      path,
      op: 'eq' as const,
      value,
      reads: nameOf(path),
    })),
    ...(conditions ?? []).map((condition, index) => ({
      ...condition,
      at: `${at}attributes.conditions[${index}]`,
      reads: nameOf(condition.path),
    })),
  ];
}

/** The rules nested in a rule, each with where it is. */
function nestedRules(rule: AuthoritiesPolicyMetadata, at: string): Array<[AuthoritiesPolicyMetadata, string]> {
  return [
    ...(rule.allOf ?? []).map((nested, index) => [nested, `${at}allOf[${index}].`] as const),
    ...(rule.anyOf ?? []).map((nested, index) => [nested, `${at}anyOf[${index}].`] as const),
    ...(rule.not ? [[rule.not, `${at}not.`] as const] : []),
  ].map(([nested, where]) => [nested, where]);
}

function everyCondition(rule: AuthoritiesPolicyMetadata, at = ''): LocatedCondition[] {
  return [
    ...conditionsOf(rule, at),
    ...nestedRules(rule, at).flatMap(([nested, where]) => everyCondition(nested, where)),
  ];
}

/** The outcome of a condition whose `path` reads `missing`. */
function outcomeFor({ op, value }: AbacCondition, missing: unknown): Outcome {
  const isAbsent = missing === undefined || missing === null;
  switch (op) {
    case 'eq':
      return { counted: value === missing, holds: undefined };
    case 'neq':
      return { counted: value !== missing, holds: undefined };
    case 'in':
      return { counted: Array.isArray(value) && value.includes(missing), holds: undefined };
    case 'notIn':
      return { counted: !(Array.isArray(value) && value.includes(missing)), holds: undefined };
    case 'exists':
      return { counted: isAbsent !== value, holds: isAbsent ? value === false : undefined };
    case 'empty':
      return { counted: value === true, holds: value === true };
    default:
      return { counted: false, holds: undefined };
  }
}

/**
 * The outcomes of a condition for a caller whose `path` reads `missing`. A caller without the object that holds the value
 * has no value either, so what the rule says with `empty` or `exists` about the object, it says about the value.
 */
function outcomesOfCondition(condition: LocatedCondition, path: string, missing: unknown): Outcomes {
  const asksForHolder = condition.op === 'empty' || condition.op === 'exists';
  const readsHolder = asksForHolder && missing === undefined && path.startsWith(`${condition.reads}.`);
  return condition.reads === path || readsHolder ? [outcomeFor(condition, missing)] : EITHER;
}

/** The outcomes of `rule` for a caller whose `path` reads `missing`, whatever else they have. */
function outcomesOf(rule: AuthoritiesPolicyMetadata, path: string, missing: unknown): Outcomes {
  const nested = (rules: AuthoritiesPolicyMetadata[]) => rules.map((inner) => outcomesOf(inner, path, missing));
  const parts: Outcomes[] = [];
  for (const other of [rule.roles, rule.permissions, rule.relationships, rule.custom, rule.guards]) {
    if (other) parts.push(EITHER);
  }
  if (rule.attributes) {
    parts.push(allHold(conditionsOf(rule, '').map((each) => outcomesOfCondition(each, path, missing))));
  }
  if (rule.allOf) parts.push(allHold(nested(rule.allOf)));
  if (rule.anyOf) parts.push(anyHolds(nested(rule.anyOf)));
  if (rule.not) parts.push(not(outcomesOf(rule.not, path, missing)));
  return rule.operator === 'OR' ? anyHolds(parts) : allHold(parts);
}

/** `user.roles` and `user.permissions` are always lists, which are empty for a caller who has none. */
const ALWAYS_LISTS: ReadonlySet<string> = new Set(['user.roles', 'user.permissions']);

/** The missing values worth asking about for `path`: the usual one, and those the rule itself compares it with. */
function missingValuesOf(path: string, conditions: LocatedCondition[], mayBeMissing: boolean): unknown[] {
  const written = conditions.flatMap(({ value }) => (Array.isArray(value) ? value : [value]));
  // `exists` says nothing about a list that is there and empty, which a rule that looks into the list can meet
  const canBeEmptyList = ['exists', 'contains'].every((op) => conditions.some((condition) => condition.op === op));
  return [
    ...(ALWAYS_LISTS.has(path) ? [[]] : mayBeMissing ? [undefined] : []),
    ...(mayBeMissing && canBeEmptyList ? [[]] : []),
    ...[null, ''].filter((each) => written.includes(each)),
  ];
}

/**
 * The conditions of `rule` that refuse a caller or a call for having no value, where the rule would admit them if the
 * missing value counted as one more value, and says neither with `empty` nor with `exists` what they get. `mayBeMissing`
 * tells which paths can be without a value.
 *
 * `rule` is one that {@link findAuthoritiesRuleProblems} finds no problem with.
 */
export function findConditionsNeedingValue(
  rule: AuthoritiesPolicyMetadata,
  mayBeMissing: (path: string) => boolean = () => true,
): ConditionNeedingValue[] {
  const byPath = new Map<string, LocatedCondition[]>();
  for (const condition of everyCondition(rule)) {
    byPath.set(condition.reads, [...(byPath.get(condition.reads) ?? []), condition]);
  }
  return [...byPath].flatMap(([path, conditions]) => {
    const refusing = missingValuesOf(path, conditions, mayBeMissing(path)).filter((missing) =>
      outcomesOf(rule, path, missing).some(({ counted, holds }) => counted && holds !== true),
    );
    if (refusing.length === 0) return [];
    return conditions
      .filter((condition) => refusing.some((missing) => outcomeFor(condition, missing).holds === undefined))
      .map(({ at, path: written, op }) => ({ at, path: written, op }));
  });
}
