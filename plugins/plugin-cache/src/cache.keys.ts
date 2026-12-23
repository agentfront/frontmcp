import { isAnonymousSubject, resolvePrincipal, subjectIssuerOf, tenantOf } from '@frontmcp/sdk';
import { NAMESPACED_NAME_SEPARATOR, namespacedName, sha256Hex } from '@frontmcp/utils';

import { CachePluginConfigurationError } from './cache.errors';
import type { CacheInvalidation } from './cache.types';

/** What a caller's identity is read from: the call's auth info, and the request's verified session. */
export interface CallerSource {
  authInfo?: { extra?: Record<string, unknown>; clientId?: string; token?: string };
  verifiedSessionId?: string;
}

/** The parts of a cached call its generation keys are built from. */
export interface CachedCall {
  /** The tool's name as declared. */
  toolName: string;
  /** The tool's name with its app's id: `<app id>:<tool name>`. */
  toolFullName: string;
  input: unknown;
  /** The caller the entry belongs to, or undefined for an entry every caller shares. */
  identity: string | undefined;
  tags: readonly string[];
}

const GENERATION_PREFIX = 'generation:';

/** Marks the generations of a tool by its name in every app. */
const ANY_APP = 'any-app:';

/**
 * The identity a cache entry belongs to (GHSA-r6v6-p4r8-p936).
 *
 * Most caches sit in front of tools whose output depends on who is asking. Without this the
 * key was the tool plus its arguments, so the first caller's response was served to every
 * later one: `getProfile({})` is the same key for everybody.
 *
 * The session is the last resort rather than the first choice, because an authenticated
 * caller can hold several sessions and should share their own cached entries across them.
 *
 * Undefined for a caller with none of these: no later call could build its key again.
 */
export function callerIdentityOf({ authInfo, verifiedSessionId }: CallerSource): string | undefined {
  const issuer = verifiedIssuerOf(authInfo);
  const tenant = tenantOf(authInfo);

  // An `anon:` id is minted per request or per session, so it names no one; the session below still can.
  const subject = authInfo?.extra?.['sub'] ?? authInfo?.extra?.['userId'];
  if (!isAnonymousSubject(subject)) return subjectIdentity('user', subject, issuer, tenant);
  if (!isAnonymousSubject(authInfo?.clientId)) return subjectIdentity('client', authInfo?.clientId, issuer, tenant);

  // Stateless, per-request and unaccepted client session ids identify no one; only a verified session does.
  if (verifiedSessionId) return `session:${verifiedSessionId}`;

  return undefined;
}

/** The bearer token a call carries, as a hash for `partition: 'token'`, or undefined without one. */
export function tokenIdentityOf({ authInfo }: CallerSource): string | undefined {
  const token = authInfo?.token;
  return typeof token === 'string' && token.length > 0 ? `token:${sha256Hex(token)}` : undefined;
}

/**
 * The calls a target's `input` names: each tool it names, by full name, with the input once that tool validated it
 * (its defaults and transforms applied), as a cached call's input is.
 */
export type ValidatedInputs = (
  toolName: string,
  app: string | undefined,
  input: Record<string, unknown>,
) => Promise<Array<{ toolFullName: string; input: unknown }>>;

/** Who invalidates: the caller's identity, and the app whose tool, resource, prompt or agent is running. */
export interface InvalidationSource {
  callerIdentity: string | undefined;
  callingApp: string | undefined;
  validatedInputs?: ValidatedInputs;
}

/**
 * The generations a cached entry's key holds: of its tool and of its tool and arguments, each in its app and by name in
 * any app, of its caller and of each of its tags. Invalidating any of them gives the entry a new key.
 */
export function generationKeysOfCall({ toolName, toolFullName, input, identity, tags }: CachedCall): string[] {
  const keys = [
    toolGenerationKey(toolFullName),
    toolGenerationKey(toolName, ANY_APP),
    callGenerationKey(toolFullName, input),
    callGenerationKey(toolName, input, ANY_APP),
  ];
  if (identity !== undefined) keys.push(callerGenerationKey(identity));
  return [...keys, ...tags.map(tagGenerationKey)];
}

/**
 * The generations an invalidation target renews: none for `{ caller: 'current' }` without a caller. A tool is the one
 * of the app it names, else of the calling app, else (with `allApps`, or when no app is calling) of every app; its
 * `input` is validated by each tool it names, so it reaches the entries the tool's validated input keyed.
 */
export async function generationKeysOfTarget(target: CacheInvalidation, source: InvalidationSource): Promise<string[]> {
  if (typeof target === 'string') return generationKeysOfTarget({ tool: target }, source);
  if ('tag' in target) return [tagGenerationKey(target.tag)];
  if ('caller' in target) {
    return source.callerIdentity === undefined ? [] : [callerGenerationKey(source.callerIdentity)];
  }
  const app = target.allApps ? undefined : (target.app ?? source.callingApp);
  const tool = app === undefined ? target.tool : namespacedName(app, target.tool);
  const scope = app === undefined ? ANY_APP : '';
  if (target.input === undefined) return [toolGenerationKey(tool, scope)];
  // Each call in its own app, so a target reaches no other input that one app's validation gives the same form
  const calls = await source.validatedInputs?.(target.tool, app, target.input);
  if (!calls) return [callGenerationKey(tool, target.input, scope)];
  return calls.map((call) => callGenerationKey(call.toolFullName, call.input));
}

/** The app of a tool, from its full name (`<app id>.<tool name>`) and its name. */
export function appOfTool(fullName: string, name: string): string | undefined {
  const suffix = `${NAMESPACED_NAME_SEPARATOR}${name}`;
  return fullName.endsWith(suffix) ? fullName.slice(0, -suffix.length) : undefined;
}

/**
 * A `keyBy` result in a form whose JSON encoding tells its values apart, with object keys sorted: a bigint, a Date (an
 * invalid one apart from every valid one) and a non-finite number are tagged. Anything but these, strings, booleans,
 * null and arrays and plain objects of them is refused, `undefined` included, which JSON would drop or turn into null.
 *
 * @throws CachePluginConfigurationError for a value it cannot key by, such as a Map, a Set or a typed array
 */
export function keyByValue(value: unknown): unknown {
  if (typeof value === 'bigint') return { $bigint: value.toString() };
  if (typeof value === 'number' && !Number.isFinite(value)) return { $number: String(value) };
  if (value instanceof Date) return { $date: Number.isNaN(value.getTime()) ? 'invalid' : value.toISOString() };
  if (Array.isArray(value)) return value.map(keyByValue);
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return value;
  const prototype = typeof value === 'object' ? Object.getPrototypeOf(value) : undefined;
  if (prototype !== Object.prototype && prototype !== null) {
    const kind =
      value === undefined
        ? 'undefined'
        : `a ${typeof value === 'object' ? (prototype?.constructor?.name ?? 'object') : typeof value}`;
    throw new CachePluginConfigurationError(
      `CachePlugin keyBy returned ${kind}, which it cannot key by: return strings, numbers, booleans, bigints, ` +
        'Dates, or arrays and plain objects of them.',
    );
  }
  const source = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(source)
      .sort()
      .map((key) => [key, keyByValue(source[key])]),
  );
}

/**
 * Reduce a value to a form whose JSON encoding does not depend on key insertion order, so the
 * same arguments always produce the same key.
 */
export function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableValue);
  }
  if (typeof value === 'object' && value !== null) {
    const source = value as Record<string, unknown>;
    return Object.keys(source)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        acc[key] = stableValue(source[key]);
        return acc;
      }, {});
  }
  return value;
}

function toolGenerationKey(tool: string, scope = ''): string {
  return `${GENERATION_PREFIX}${scope}tool:${tool}`;
}

function callGenerationKey(tool: string, input: unknown, scope = ''): string {
  return `${GENERATION_PREFIX}${scope}call:${sha256Hex(JSON.stringify({ tool, input: stableValue(input) }))}`;
}

/**
 * The identities the entries of a signed-in user can be kept under: as their subject, and as the client id a verified
 * token names them by, each with the issuer and tenant of their token.
 */
export function identitiesOfUser(user: {
  sub: string;
  issuer?: string;
  tenantId?: string;
  principalIssuer?: string;
}): string[] {
  const issuer = user.issuer ?? (user.principalIssuer || undefined);
  return [
    subjectIdentity('user', user.sub, issuer, user.tenantId),
    subjectIdentity('client', user.sub, issuer, user.tenantId),
  ];
}

export function callerGenerationKey(identity: string): string {
  return `${GENERATION_PREFIX}caller:${sha256Hex(identity)}`;
}

function tagGenerationKey(tag: string): string {
  return `${GENERATION_PREFIX}tag:${tag}`;
}

/** The issuer that named the caller's subject (see `subjectIssuerOf`), or undefined when the token names none. */
function verifiedIssuerOf(authInfo: unknown): string | undefined {
  const info = authInfo as Partial<Record<string, unknown>> | undefined;
  const tokenIssuer = resolvePrincipal(info).claims['iss'];
  const { principalIssuer, signInIssuer } = (info?.['extra'] ?? {}) as Record<string, unknown>;
  const issuer = subjectIssuerOf(typeof tokenIssuer === 'string' ? tokenIssuer : '', principalIssuer, signInIssuer);
  return issuer.length > 0 ? issuer : undefined;
}

/**
 * A signed-in caller's identity: `<kind>:<subject>`, paired with the issuer of its token when the token names one,
 * since a subject is unique only within its issuer, and with its tenant when the server sets `auth.tenant`.
 */
function subjectIdentity(
  kind: 'user' | 'client',
  subject: unknown,
  issuer: string | undefined,
  tenant: string | undefined,
): string {
  const identity = `${kind}:${subject}`;
  if (tenant !== undefined) return JSON.stringify({ issuer: issuer ?? '', tenant, identity });
  return issuer === undefined ? identity : JSON.stringify([issuer, identity]);
}
