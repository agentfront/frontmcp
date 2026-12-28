// What a registry write may set, and how a stored entry's rules and the server-wide policy narrow its scopes.
import { canonicalJson } from '@frontmcp/utils';

import { wagEntryProblems, wagMatchClaimProblem, wagScopeProblem } from './wag.config';
import {
  WAG_DEFAULT_ALGORITHMS,
  WAG_DEFAULT_RATE_LIMIT_WINDOW_MS,
  WAG_MAX_ACCESS_TOKEN_TTL_SECONDS,
} from './wag.constants';
import { intersectWagScopes } from './wag.policy';
import type {
  WagRegistryActor,
  WagRegistryEntryInput,
  WagRegistryEntryPatch,
  WagRegistryPolicy,
  WagRegistryRule,
  WagRegistryScopesFor,
  WagStoredEntry,
} from './wag.registry.types';
import type { WagGrantEntry, WagPolicy } from './wag.types';

/**
 * The most requests a stored entry's `rateLimit` may allow per window.
 * @experimental
 */
export const WAG_REGISTRY_MAX_RATE_LIMIT_REQUESTS = 100_000;

/**
 * The shortest and longest window of a stored entry's `rateLimit`, in milliseconds.
 * @experimental
 */
export const WAG_REGISTRY_RATE_LIMIT_WINDOW_MS = { min: 1_000, max: 3_600_000 } as const;

/**
 * The most agents a stored entry's `maxAgents` may admit.
 * @experimental
 */
export const WAG_REGISTRY_MAX_AGENTS = 100_000;

/**
 * The fields of a stored entry `update` never changes.
 * @experimental
 */
export const WAG_REGISTRY_IMMUTABLE_FIELDS: readonly string[] = ['id', 'issuer', 'match', 'tenant'];

const INPUT_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'issuer',
  'jwks',
  'jwksUri',
  'discovery',
  'algorithms',
  'match',
  'tenant',
  'audTenants',
  'scopes',
  'rules',
  'accessTokenTtlSeconds',
  'maxAssertionLifetimeSeconds',
  'resources',
  'apps',
  'rateLimit',
  'maxAgents',
]);

const REFUSED_FIELD_REASONS: Readonly<Record<string, string>> = {
  subjectPrefix: 'subjectPrefix cannot be set: the subject of a workload token is wag:<id>:<sub>',
  policy: 'policy cannot be set on a stored entry: use rules',
  allowLoopback: 'allowLoopback cannot be set on a stored entry: keys are fetched over https only',
};

/**
 * The server limits a registry write is checked against.
 * @experimental
 */
export interface WagRegistryWriteLimits {
  /** The scopes every tenant of the entry may name ({@link wagRegistryScopeTenants}); undefined allows none. */
  tenantScopes: readonly string[] | undefined;
  /** The server's access-token lifetime, in seconds. */
  maxAccessTokenTtlSeconds: number;
  /** Whether `NODE_ENV` is `production`. */
  production?: boolean;
  /** Whether the server writes a tenant into WAG tokens (`auth.tenant`); without it, entries name no tenant. */
  tenantsAllowed?: boolean;
  /** Whether `auth.tenant` reads a tenant back from the WAG tokens that carry it; unset reads every tenant back. */
  tenantReadsBack?: (tenant: string) => boolean;
}

/**
 * The limits of the entry a write stores, read once its fields are known.
 * @experimental
 */
export type WagRegistryLimitsOf = (entry: WagRegistryEntryInput) => Promise<WagRegistryWriteLimits>;

/**
 * The tenants whose scopes an entry keeps to: every tenant it names; for one that names none, the caller's, or no
 * tenant (`undefined`) for a registry administrator.
 * @experimental
 */
export function wagRegistryScopeTenants(
  entry: WagRegistryEntryInput,
  actor: WagRegistryActor,
): ReadonlyArray<string | undefined> {
  const named = [...new Set(entryTenantsOf(entry))];
  if (named.length > 0) return named;
  return [actor.registryAdmin ? undefined : actor.tenant];
}

/**
 * The entry a valid `add` input stores (its tenant set from the caller), or every reason it is refused.
 * @experimental
 */
export async function wagRegistryAddInput(
  input: unknown,
  actor: WagRegistryActor,
  limitsOf: WagRegistryLimitsOf,
): Promise<{ entry: WagRegistryEntryInput } | { problems: string[] }> {
  const shapeProblems = inputShapeProblems(input);
  if (shapeProblems.length > 0) return { problems: shapeProblems };
  const given = withoutUndefined(input as Record<string, unknown>) as unknown as WagRegistryEntryInput;
  const tenantProblems = tenantRuleProblems(given, actor);
  if (tenantProblems.length > 0) return { problems: tenantProblems };
  // An entry that maps aud_tenant values to tenants names no tenant of its own
  const tenant = given.tenant ?? (given.audTenants === undefined ? actor.tenant : undefined);
  const entry: WagRegistryEntryInput = { ...given, ...(tenant !== undefined && { tenant }) };
  const problems = wagRegistryEntryProblems(entry, actor, await limitsOf(entry));
  return problems.length > 0 ? { problems } : { entry };
}

/**
 * The entry an `update` stores (the stored fields with the patch over them), or every reason it is refused.
 * @experimental
 */
export async function wagRegistryPatchedInput(
  stored: WagStoredEntry,
  patch: unknown,
  actor: WagRegistryActor,
  limitsOf: WagRegistryLimitsOf,
): Promise<{ entry: WagRegistryEntryInput } | { problems: string[] }> {
  if (!isPlainObject(patch)) return { problems: ['the patch must be an object'] };
  const immutable = Object.keys(patch).filter((field) => WAG_REGISTRY_IMMUTABLE_FIELDS.includes(field));
  if (immutable.length > 0) {
    return {
      problems: immutable.map((field) => `${field} cannot change: remove the entry and add one with a new id`),
    };
  }
  const shapeProblems = inputShapeProblems(patch, true);
  if (shapeProblems.length > 0) return { problems: shapeProblems };
  const storedFields = inputFieldsOf(stored);
  // audTenants names the entry's tenant, which never changes: a patch replaces it, and never clears it
  const { audTenants = storedFields.audTenants, ...changes } = patch as WagRegistryEntryPatch;
  const merged = { ...storedFields, ...changes, audTenants } as Record<string, unknown>;
  // Any other field the patch sets to undefined is cleared
  const entry = withoutUndefined(merged) as unknown as WagRegistryEntryInput;
  const tenantProblems = tenantRuleProblems(entry, actor);
  if (tenantProblems.length > 0) return { problems: tenantProblems };
  const problems = wagRegistryEntryProblems(entry, actor, keepingStoredTenants(await limitsOf(entry), storedFields));
  problems.push(...beyondApprovalProblems(stored, entry, actor));
  return problems.length > 0 ? { problems } : { entry };
}

type StaysWithinApproval = (approved: WagRegistryEntryInput, changed: WagRegistryEntryInput) => boolean;

/** The fields an approval covers, each with whether an update of the active entry stays within what was approved. */
const APPROVED_FIELDS = {
  scopes: ({ scopes: approved = [] }, { scopes: changed = [] }) => holdsAll(approved, changed),
  rules: (approved, changed) => sameRulesWithinScopes(approved.rules, changed.rules),
  jwks: (approved, changed) => canonicalJson(approved.jwks ?? null) === canonicalJson(changed.jwks ?? null),
  jwksUri: (approved, changed) => approved.jwksUri === changed.jwksUri,
  discovery: (approved, changed) => approved.discovery === changed.discovery,
  algorithms: ({ algorithms: approved = WAG_DEFAULT_ALGORITHMS }, { algorithms: changed = WAG_DEFAULT_ALGORITHMS }) =>
    holdsAll(approved, changed),
  resources: ({ resources: approved }, { resources: changed }) =>
    approved === undefined || (changed !== undefined && holdsAll(approved, changed)),
  maxAgents: ({ maxAgents: approved = Infinity }, { maxAgents: changed = Infinity }) => changed <= approved,
  rateLimit: ({ rateLimit: approved }, { rateLimit: changed }) =>
    approved === undefined ||
    (changed !== undefined && windowOf(changed) === windowOf(approved) && changed.maxRequests <= approved.maxRequests),
} satisfies Partial<Record<keyof WagRegistryEntryInput, StaysWithinApproval>>;

function windowOf({ windowMs = WAG_DEFAULT_RATE_LIMIT_WINDOW_MS }: { windowMs?: number }): number {
  return windowMs;
}

/** Only a registry administrator takes an active entry beyond its approval. */
function beyondApprovalProblems(
  stored: WagStoredEntry,
  entry: WagRegistryEntryInput,
  actor: WagRegistryActor,
): string[] {
  if (actor.registryAdmin || stored.status !== 'active') return [];
  return Object.entries(APPROVED_FIELDS)
    .filter(([, staysWithinApproval]) => !staysWithinApproval(stored, entry))
    .map(
      ([field]) =>
        `only a registry administrator makes this change of ${field} in an active entry. ` +
        'Disable the entry, change it and have it approved again',
    );
}

/** Whether every grant selects the same rule as before, if there was any, and gets no scope it did not get. */
function sameRulesWithinScopes(
  before: readonly WagRegistryRule[] | undefined,
  after: readonly WagRegistryRule[] | undefined,
): boolean {
  if (before === undefined) return true;
  if (before.length !== after?.length) return false;
  return before.every((rule, index) => {
    const changed = after[index];
    const sameCondition = changed.claim === rule.claim && canonicalJson(changed.in) === canonicalJson(rule.in);
    return sameCondition && holdsAll(rule.scopes, changed.scopes);
  });
}

/** The limits of an update, under which a tenant the entry already names is not read back again. */
function keepingStoredTenants(
  limits: WagRegistryWriteLimits,
  storedFields: WagRegistryEntryInput,
): WagRegistryWriteLimits {
  const readsBack = limits.tenantReadsBack;
  if (readsBack === undefined) return limits;
  const storedTenants = new Set(entryTenantsOf(storedFields));
  return { ...limits, tenantReadsBack: (tenant) => storedTenants.has(tenant) || readsBack(tenant) };
}

/** The tenants an entry names: its tenant, else the values of its audTenants. */
function entryTenantsOf(entry: WagRegistryEntryInput): string[] {
  return entry.tenant === undefined ? Object.values(entry.audTenants ?? {}) : [entry.tenant];
}

/**
 * The input fields of a stored entry, without the fields the registry manages.
 * @experimental
 */
export function inputFieldsOf(stored: WagStoredEntry): WagRegistryEntryInput {
  const fields: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(stored)) {
    if (INPUT_FIELDS.has(name) && value !== undefined) fields[name] = value;
  }
  return fields as unknown as WagRegistryEntryInput;
}

/**
 * Every reason a stored entry's fields are refused: the static entry rules, then the registry's own.
 * @experimental
 */
export function wagRegistryEntryProblems(
  entry: WagRegistryEntryInput,
  actor: WagRegistryActor,
  limits: WagRegistryWriteLimits,
): string[] {
  const asGrantEntry: WagGrantEntry = { profile: 'wag', ...grantFieldsOf(entry) };
  const problems = wagEntryProblems(asGrantEntry, { stored: true, production: limits.production });
  if (limits.tenantsAllowed === false && (entry.tenant !== undefined || entry.audTenants !== undefined)) {
    problems.push('tenant and audTenants need auth.tenant, the claim WAG tokens carry their tenant in');
  }
  for (const tenant of new Set(entryTenantsOf(entry))) {
    if (limits.tenantReadsBack?.(tenant) === false) {
      problems.push(`auth.tenant does not read the tenant '${tenant}' back from the tokens of this entry`);
    }
  }
  const ttlCap = Math.min(limits.maxAccessTokenTtlSeconds, WAG_MAX_ACCESS_TOKEN_TTL_SECONDS);
  if (entry.accessTokenTtlSeconds !== undefined && entry.accessTokenTtlSeconds > ttlCap) {
    problems.push(`accessTokenTtlSeconds must be at most ${ttlCap}`);
  }
  if (!actor.registryAdmin) {
    if (entry.jwks !== undefined || entry.jwksUri !== undefined || entry.discovery !== true) {
      problems.push("a tenant administrator's entry takes its keys by discovery: true only");
    }
    if (entry.apps !== undefined) problems.push('apps can be set by a registry administrator only');
  }
  problems.push(...scopeLimitProblems(entry.scopes ?? [], limits.tenantScopes));
  problems.push(...rulesProblems(entry.rules, entry.scopes ?? []));
  problems.push(...limitProblems(entry));
  return problems;
}

/**
 * The scopes a grant gets from a stored entry's rules: the first rule whose claim holds one of its values, else none.
 * @experimental
 */
export function wagRegistryRuleScopes(
  rules: readonly WagRegistryRule[],
  claims: Readonly<Record<string, unknown>>,
): string[] {
  for (const rule of rules) {
    const value = Object.hasOwn(claims, rule.claim) ? claims[rule.claim] : undefined;
    if (typeof value === 'string' && rule.in.includes(value)) return [...rule.scopes];
  }
  return [];
}

/**
 * The `policy` a stored entry runs: its rules, the server-wide `registry.policy` and the scopes of the token's tenant
 * (`tenantScopes`), intersected; undefined with none of them.
 * @experimental
 */
export function wagStoredEntryPolicy(
  stored: WagStoredEntry,
  registryPolicy: WagRegistryPolicy | undefined,
  tenantScopes?: WagRegistryScopesFor,
): WagPolicy | undefined {
  const { rules } = stored;
  if (rules === undefined && registryPolicy === undefined && tenantScopes === undefined) return undefined;
  const frozen = Object.freeze(structuredClone(stored));
  return async (context) => {
    const ruleScopes = rules === undefined ? undefined : wagRegistryRuleScopes(rules, context.claims);
    const serverResult: unknown = registryPolicy === undefined ? undefined : await registryPolicy(frozen, context);
    if (serverResult === false) return false;
    if (serverResult !== undefined && !isStringArray(serverResult)) {
      throw new TypeError('registry.policy must return string[], false or undefined');
    }
    const limits = [ruleScopes, serverResult, await tenantScopes?.(context.entry.tenant)];
    const [first, ...others] = limits.filter((limit) => limit !== undefined);
    return first === undefined ? undefined : intersectWagScopes(first, ...others);
  };
}

/**
 * The fields of a stored entry a `wag` grant entry carries; the policy is added by the registry.
 * @experimental
 */
export function grantFieldsOf(entry: WagRegistryEntryInput): Omit<WagGrantEntry, 'profile'> {
  const { rules: _rules, ...fields } = entry;
  return fields;
}

function inputShapeProblems(input: unknown, isPatch = false): string[] {
  if (!isPlainObject(input)) return ['the entry must be an object'];
  const problems: string[] = [];
  for (const field of Object.keys(input)) {
    const refused = REFUSED_FIELD_REASONS[field];
    if (refused) problems.push(refused);
    else if (!INPUT_FIELDS.has(field)) problems.push(`${field} cannot be set`);
  }
  const record = input as Record<string, unknown>;
  const checks: Array<[string, (value: unknown) => boolean, string]> = [
    ['id', isString, 'a string'],
    ['issuer', isString, 'a string'],
    ['jwks', isKeySet, 'a JSON Web Key Set'],
    ['jwksUri', isString, 'a string'],
    ['discovery', isBoolean, 'a boolean'],
    ['algorithms', isStringArray, 'a list of strings'],
    ['match', isMatch, 'an object { claim, value } of strings'],
    ['tenant', isNonEmptyString, 'a non-empty string'],
    ['audTenants', isStringRecord, 'an object of strings'],
    ['scopes', isStringArray, 'a list of strings'],
    ['rules', isRuleList, 'a list of { claim, in, scopes }'],
    ['accessTokenTtlSeconds', isNumber, 'a number'],
    ['maxAssertionLifetimeSeconds', isNumber, 'a number'],
    ['resources', isStringArray, 'a list of strings'],
    ['apps', isStringArray, 'a list of strings'],
    ['rateLimit', isRateLimit, 'an object { maxRequests, windowMs? } of integers'],
    ['maxAgents', isNumber, 'a number'],
  ];
  for (const [field, check, expected] of checks) {
    const value = record[field];
    if (value === undefined) {
      if (!isPatch && (field === 'id' || field === 'issuer')) problems.push(`${field} is required`);
      continue;
    }
    if (!check(value)) problems.push(`${field} must be ${expected}`);
  }
  return problems;
}

function tenantRuleProblems(entry: WagRegistryEntryInput, actor: WagRegistryActor): string[] {
  if (actor.registryAdmin) return [];
  const problems: string[] = [];
  if (entry.tenant !== undefined && entry.tenant !== actor.tenant) problems.push("tenant must be the caller's tenant");
  const audTenantValues = Object.values(entry.audTenants ?? {});
  if (audTenantValues.some((tenant) => tenant !== actor.tenant)) {
    problems.push("every audTenants value must be the caller's tenant");
  }
  return problems;
}

function scopeLimitProblems(scopes: readonly string[], tenantScopes: readonly string[] | undefined): string[] {
  if (scopes.length === 0) return [];
  if (tenantScopes === undefined) {
    return ['scopes cannot be set: neither registry.scopesFor nor allowedScopes names the scopes of this tenant'];
  }
  const outside = scopes.filter((scope) => !tenantScopes.includes(scope));
  return outside.length > 0 ? [`scopes outside this tenant's scopes: ${outside.join(', ')}`] : [];
}

function rulesProblems(rules: readonly WagRegistryRule[] | undefined, entryScopes: readonly string[]): string[] {
  if (rules === undefined) return [];
  const problems: string[] = [];
  for (const [index, rule] of rules.entries()) {
    const claimProblem = wagMatchClaimProblem(rule.claim);
    if (claimProblem) problems.push(`rules[${index}].claim ${claimProblem}`);
    if (rule.in.length === 0 || rule.in.some((value) => value.length === 0)) {
      problems.push(`rules[${index}].in must list non-empty values`);
    }
    for (const scope of rule.scopes) {
      const scopeProblem = wagScopeProblem(scope);
      if (scopeProblem) problems.push(`rules[${index}]: ${scopeProblem}`);
      else if (!entryScopes.includes(scope))
        problems.push(`rules[${index}] scope '${scope}' is not in the entry's scopes`);
    }
  }
  return problems;
}

function limitProblems(entry: WagRegistryEntryInput): string[] {
  const problems: string[] = [];
  const { rateLimit, maxAgents } = entry;
  if (rateLimit !== undefined) {
    if (!isIntegerWithin(rateLimit.maxRequests, 1, WAG_REGISTRY_MAX_RATE_LIMIT_REQUESTS)) {
      problems.push(`rateLimit.maxRequests must be an integer from 1 to ${WAG_REGISTRY_MAX_RATE_LIMIT_REQUESTS}`);
    }
    const { min, max } = WAG_REGISTRY_RATE_LIMIT_WINDOW_MS;
    if (rateLimit.windowMs !== undefined && !isIntegerWithin(rateLimit.windowMs, min, max)) {
      problems.push(`rateLimit.windowMs must be an integer from ${min} to ${max}`);
    }
  }
  if (maxAgents !== undefined && !isIntegerWithin(maxAgents, 1, WAG_REGISTRY_MAX_AGENTS)) {
    problems.push(`maxAgents must be an integer from 1 to ${WAG_REGISTRY_MAX_AGENTS}`);
  }
  return problems;
}

function holdsAll(list: readonly string[], values: readonly string[]): boolean {
  return values.every((value) => list.includes(value));
}

function withoutUndefined(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
}

function isIntegerWithin(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isString);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isPlainObject(value) && Object.values(value).every(isString);
}

function isMatch(value: unknown): boolean {
  return (
    isPlainObject(value) && isString(value['claim']) && isString(value['value']) && Object.keys(value).length === 2
  );
}

function isKeySet(value: unknown): boolean {
  return isPlainObject(value) && Array.isArray(value['keys']) && value['keys'].every(isPlainObject);
}

function isRateLimit(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const extra = Object.keys(value).filter((field) => field !== 'maxRequests' && field !== 'windowMs');
  return (
    extra.length === 0 &&
    isNumber(value['maxRequests']) &&
    (value['windowMs'] === undefined || isNumber(value['windowMs']))
  );
}

function isRuleList(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.every(
    (rule) =>
      isPlainObject(rule) &&
      Object.keys(rule).every((field) => field === 'claim' || field === 'in' || field === 'scopes') &&
      isString(rule['claim']) &&
      isStringArray(rule['in']) &&
      isStringArray(rule['scopes']),
  );
}
