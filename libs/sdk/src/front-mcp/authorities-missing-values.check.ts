import {
  findConditionsNeedingValue,
  type AuthoritiesEngine,
  type AuthoritiesPolicyMetadata,
  type ConditionNeedingValue,
} from '@frontmcp/auth';
import { getEnv } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../common/interfaces/logger.interface';
import type { EntryAuthorities } from './authorities-rules.check';

/** The part of an entry's metadata that says which arguments a call always has. */
interface ArgumentsMetadata {
  inputSchema?: unknown;
  /** A prompt's arguments. */
  arguments?: unknown;
  uriTemplate?: unknown;
}

/** What a rule reads as no value: it has nothing to compare. */
const isMissing = (value: unknown) =>
  value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);

function hasSafeParse(
  schema: unknown,
): schema is { safeParse(value: unknown): { success: boolean; data?: unknown }; shape?: unknown } {
  return typeof (schema as { safeParse?: unknown } | undefined)?.safeParse === 'function';
}

/** Whether a field's schema accepts a call without it, and gives no value for it then: a default can be an empty one. */
function acceptsNoValue(field: unknown): boolean {
  if (!hasSafeParse(field)) return true;
  try {
    return [undefined, null].some((none) => {
      const parsed = field.safeParse(none);
      return parsed.success && isMissing(parsed.data);
    });
  } catch {
    return true;
  }
}

/** The names a URI template always has a value for: those outside a query expression (`{?page}`, `{&page}`). */
function requiredTemplateParams(uriTemplate: string): Set<string> {
  const names = [...uriTemplate.matchAll(/\{([^{}]+)\}/g)]
    .filter(([, expression]) => !/^[?&]/.test(expression))
    .flatMap(([, expression]) => expression.replace(/^[+#./;]/, '').split(','));
  return new Set(names.map((name) => name.split(/[*:]/)[0].trim()));
}

/** Whether a call that an object's schema accepts can leave out the member at `path`, or an object on the way to it. */
function mayOmitMember(schema: unknown, path: readonly string[]): boolean {
  const shape = hasSafeParse(schema) ? schema.shape : schema;
  const [name, ...rest] = path;
  if (typeof shape !== 'object' || shape === null || !Object.hasOwn(shape, name)) return true;
  const member = (shape as Record<string, unknown>)[name];
  return acceptsNoValue(member) || (rest.length > 0 && mayOmitMember(member, rest));
}

/**
 * Whether a call the entry accepts can leave out the argument `name`, or a member of one (`filter.region`). Where its
 * metadata doesn't tell, it can: a skill, a resource with a fixed URI, a schema of another library than Zod.
 */
export function mayOmitArgument(metadata: unknown, name: string): boolean {
  const { inputSchema, arguments: promptArguments, uriTemplate } = (metadata ?? {}) as ArgumentsMetadata;
  // A prompt's arguments and a template's parameters are texts, which have no members: a path with a dot reads nothing
  // of them, one whose whole name is `file.name` included
  if (name.includes('.') && (Array.isArray(promptArguments) || typeof uriTemplate === 'string')) return true;
  if (Array.isArray(promptArguments)) {
    const declared = (promptArguments as Array<{ name?: string; required?: boolean }>).find((arg) => arg.name === name);
    return declared?.required !== true;
  }
  if (typeof uriTemplate === 'string') return !requiredTemplateParams(uriTemplate).has(name);
  return mayOmitMember(inputSchema, name.split('.'));
}

const isArgument = (path: string) => path.startsWith('input.');

/** Whether what a condition reads can be missing when `entry` is used. */
function mayBeMissing(entry: EntryAuthorities, path: string): boolean {
  // Every caller has a kind of principal, and an environment variable that is set is there for every caller
  if (path === 'user.principal') return false;
  if (path.startsWith('env.')) return !getEnv(path.slice('env.'.length));
  return !isArgument(path) || (entry.mayOmit?.(path.slice('input.'.length)) ?? true);
}

/** A rule that needs a value, with what declares it and which of its conditions do. */
interface RuleNeedingValue {
  rule: object;
  declaredBy: string;
  isProfile: boolean;
  users: string[];
  conditions: Map<string, ConditionNeedingValue>;
}

function rulesNeedingValue(engine: AuthoritiesEngine, entries: readonly EntryAuthorities[]): RuleNeedingValue[] {
  const found = new Map<object, RuleNeedingValue>();
  const read = (entry: EntryAuthorities, rule: AuthoritiesPolicyMetadata | undefined, profile?: string) => {
    if (!rule) return;
    const conditions = findConditionsNeedingValue(rule, (path) => mayBeMissing(entry, path));
    if (conditions.length === 0) return;
    const declaredBy = profile === undefined ? entry.label : `profile "${profile}"`;
    const known: RuleNeedingValue = found.get(rule) ?? {
      rule,
      declaredBy,
      isProfile: profile !== undefined,
      users: [],
      conditions: new Map(),
    };
    known.users.push(entry.label);
    for (const condition of conditions) known.conditions.set(`${condition.at} ${condition.path}`, condition);
    found.set(rule, known);
  };
  for (const entry of entries) {
    const { authorities } = entry;
    const names = typeof authorities === 'string' ? [authorities] : authorities;
    if (!Array.isArray(names)) read(entry, names as AuthoritiesPolicyMetadata);
    else for (const name of names as string[]) read(entry, engine.resolveProfile(name), name);
  }
  return [...found.values()];
}

/** The rules named so far, each with what declares it: a server checks its entries in several steps, and may have several scopes. */
const named = new WeakMap<object, Set<string>>();

function isNamedFirst({ rule, declaredBy }: RuleNeedingValue): boolean {
  const known = named.get(rule) ?? new Set<string>();
  named.set(rule, known);
  if (known.has(declaredBy)) return false;
  known.add(declaredBy);
  return true;
}

const MAX_LISTED = 5;

function listed(items: string[]): string {
  const more = items.length - MAX_LISTED;
  return items.slice(0, MAX_LISTED).join(', ') + (more > 0 ? ` and ${more} more` : '');
}

/**
 * How the author of a rule says what a missing value gets. A list has no arguments, so it leaves out an entry whose rule
 * asks for one to be there: an argument is asked for where the entry declares it.
 */
function adviceFor(conditions: readonly ConditionNeedingValue[]): string {
  const areArguments = conditions.map(({ path }) => isArgument(path));
  return [
    "To admit a caller or a call without it, put the condition in an anyOf beside { path, op: 'empty', value: true }",
    ...(areArguments.includes(false)
      ? ["to say that a caller without it is refused, put { path, op: 'empty', value: false } beside it"]
      : []),
    ...(areArguments.includes(true)
      ? [
          "to refuse a call without an argument, make the argument required (`inputSchema`, a prompt's `required`, a path parameter)",
        ]
      : []),
  ].join('; ');
}

/**
 * Name each rule that refuses a caller or a call for having no value, without saying so (see
 * {@link findConditionsNeedingValue}): one warning for a rule, with its entries, paths and operators. It carries no value
 * of the rule, which can be a secret.
 */
export function warnAboutRulesNeedingValue(
  engine: AuthoritiesEngine,
  entries: readonly EntryAuthorities[],
  logger: Pick<FrontMcpLogger, 'warn'>,
): void {
  for (const found of rulesNeedingValue(engine, entries)) {
    if (!isNamedFirst(found)) continue;
    const { declaredBy, isProfile, users } = found;
    const whose = isProfile ? `${declaredBy} (used by ${listed(users)})` : listed(users);
    const needing = [...found.conditions.values()];
    const conditions = needing.map(({ at, path, op }) => `${at} ('${path}' ${op})`);
    logger.warn(
      `The authorities of ${whose} deny where a value is missing: ${listed(conditions)}. ${adviceFor(needing)} (BC2-510).`,
    );
  }
}
