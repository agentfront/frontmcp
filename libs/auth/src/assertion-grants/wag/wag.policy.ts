import { WAG_POLICY_TIMEOUT_MS } from './wag.constants';
import type { WagPolicy, WagPolicyContext } from './wag.types';

/**
 * What a `policy` run decided: the most the agent gets (`undefined`: no narrowing), or a refusal.
 * @experimental
 */
export type WagPolicyOutcome =
  | { scopes: readonly string[] | undefined }
  | { refusal: 'denied_by_policy' }
  | { refusal: 'policy_failed'; cause: unknown };

/**
 * What a `policy` run reads: the verified claims and the request.
 * @experimental
 */
export interface WagPolicyInput {
  claims: Readonly<Record<string, unknown>>;
  entry: { id: string; issuer: string; tenant?: string };
  requestedScopes: readonly string[];
  resource: string;
}

/** The claim a policy never sees: a display name, never an authorization input (WAG §5.1). */
const DISPLAY_ONLY_CLAIM = 'nickname';

/**
 * Run an entry's `policy`: `false` denies; a throw, another result type or no result within 2 s is `policy_failed`.
 * @experimental
 */
export async function runWagPolicy(
  policy: WagPolicy | undefined,
  input: WagPolicyInput,
  timeoutMs: number = WAG_POLICY_TIMEOUT_MS,
): Promise<WagPolicyOutcome> {
  if (policy === undefined) return { scopes: undefined };
  const context = wagPolicyContext(input);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`policy gave no result within ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    const result: unknown = await Promise.race([Promise.resolve().then(() => policy(context)), timedOut]);
    return outcomeOf(result);
  } catch (cause) {
    return { refusal: 'policy_failed', cause };
  } finally {
    clearTimeout(timer);
  }
}

function outcomeOf(result: unknown): WagPolicyOutcome {
  if (result === undefined) return { scopes: undefined };
  if (result === false) return { refusal: 'denied_by_policy' };
  if (Array.isArray(result) && result.every((scope) => typeof scope === 'string')) {
    return { scopes: Object.freeze([...result]) };
  }
  return { refusal: 'policy_failed', cause: new TypeError('policy must return string[], false or undefined') };
}

/**
 * The context a policy is given: frozen copies with null prototypes, and claims without `nickname`.
 * @experimental
 */
export function wagPolicyContext(input: WagPolicyInput): WagPolicyContext {
  const claims = Object.create(null) as Record<string, unknown>;
  for (const [name, value] of Object.entries(input.claims)) {
    if (name === DISPLAY_ONLY_CLAIM) continue;
    claims[name] = frozenCopy(value);
  }
  const entry = Object.create(null) as { id: string; issuer: string; tenant?: string };
  entry.id = input.entry.id;
  entry.issuer = input.entry.issuer;
  if (input.entry.tenant !== undefined) entry.tenant = input.entry.tenant;
  return Object.freeze({
    claims: Object.freeze(claims),
    entry: Object.freeze(entry),
    requestedScopes: Object.freeze([...input.requestedScopes]),
    resource: input.resource,
  });
}

function frozenCopy(value: unknown): unknown {
  if (Array.isArray(value)) return Object.freeze(value.map(frozenCopy));
  if (value === null || typeof value !== 'object') return value;
  const copy = Object.create(null) as Record<string, unknown>;
  for (const [name, member] of Object.entries(value)) copy[name] = frozenCopy(member);
  return Object.freeze(copy);
}

/**
 * The scopes in `scopes` that every given limit also holds; an undefined limit does not narrow.
 * @experimental
 */
export function intersectWagScopes(
  scopes: readonly string[],
  ...limits: ReadonlyArray<readonly string[] | undefined>
): string[] {
  return [...new Set(scopes)].filter((scope) => limits.every((limit) => limit === undefined || limit.includes(scope)));
}
