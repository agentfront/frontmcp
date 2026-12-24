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
    ...callGenerationKeys(toolFullName, input),
    ...callGenerationKeys(toolName, input, ANY_APP),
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
  if (!calls) return callGenerationKeys(tool, target.input, scope);
  return calls.flatMap((call) => callGenerationKeys(call.toolFullName, call.input));
}

/** The app of a tool, from its full name (`<app id>.<tool name>`) and its name. */
export function appOfTool(fullName: string, name: string): string | undefined {
  const suffix = `${NAMESPACED_NAME_SEPARATOR}${name}`;
  return fullName.endsWith(suffix) ? fullName.slice(0, -suffix.length) : undefined;
}

/**
 * A `keyBy` result in a form whose JSON encoding tells its values apart ({@link keyForm}). It may hold strings, numbers,
 * booleans, null, bigints, Dates, and arrays and plain objects of them.
 *
 * @throws CachePluginConfigurationError for anything else, `undefined` included
 */
export function keyByValue(value: unknown): unknown {
  return keyForm(value, false);
}

/**
 * The validated arguments of a call, or a credential, in a form whose JSON encoding tells them apart
 * ({@link keyForm}). Beside what `keyBy` may return, they may hold URLs, Maps, Sets, typed arrays and `undefined`; a
 * property set to `undefined` counts as left out.
 *
 * @throws CachePluginConfigurationError for anything else, such as a class instance, whose state its keys may not show
 */
export function keyByArguments(value: unknown): unknown {
  return keyForm(value, true);
}

/**
 * Plain JSON as it is, with object keys sorted, and every other value as an object with a `$` tag. A plain object's key
 * that starts with `$` gets another one, so no plain object looks like a tag.
 */
function keyForm(value: unknown, ofArguments: boolean): unknown {
  const form = (item: unknown) => keyForm(item, ofArguments);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return { $bigint: value.toString() };
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return { $number: '-0' };
    return Number.isFinite(value) ? value : { $number: String(value) };
  }
  if (isPlainArray(value)) return value.map(form);
  if (isPlainObject(value)) {
    const keys = Object.keys(value).filter((key) => !ofArguments || value[key] !== undefined);
    return Object.fromEntries(keys.sort().map((key) => [key.startsWith('$') ? `$${key}` : key, form(value[key])]));
  }
  if (isBare(value, Date)) return { $date: Number.isNaN(value.getTime()) ? 'invalid' : value.toISOString() };
  if (ofArguments) {
    if (value === undefined) return { $undefined: true };
    if (isBare(value, URL)) return { $url: value.href };
    if (isBare(value, Map)) return { $map: Array.from(value, ([key, item]) => [form(key), form(item)]) };
    if (isBare(value, Set)) return { $set: Array.from(value, form) };
    if (isTypedArray(value)) {
      const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      return { $bytes: [value.constructor.name, sha256Hex(bytes)] };
    }
  }
  throw new CachePluginConfigurationError(
    ofArguments
      ? `CachePlugin found ${kindOf(value)} in the arguments, which it cannot key by: have the input schema return ` +
          'plain JSON values, bigints, Dates, URLs, Maps, Sets or typed arrays.'
      : `CachePlugin keyBy returned ${kindOf(value)}, which it cannot key by: return strings, numbers, booleans, ` +
          'bigints, Dates, or arrays and plain objects of them.',
  );
}

/**
 * Whether `prototype` is the built-in one, of this realm or another, that has `method` of its own and `above` others
 * above it. A class has at least one more: `Object.prototype` is above it, or the built-in class it extends.
 */
function isBuiltIn(prototype: unknown, method: string, above: number): boolean {
  if (typeof Object.getOwnPropertyDescriptor(prototype, method)?.value !== 'function') return false;
  let count = 0;
  for (let next = Object.getPrototypeOf(prototype); next !== null; next = Object.getPrototypeOf(next)) count++;
  return count === above;
}

/** An array that holds its items and nothing else: no gaps, no properties of its own. */
function isPlainArray(value: unknown): value is unknown[] {
  return (
    Array.isArray(value) &&
    isBuiltIn(Object.getPrototypeOf(value), 'push', 1) &&
    Reflect.ownKeys(value).length === value.length + 1 &&
    Object.keys(value).every((key, index) => key === String(index))
  );
}

/** An object that holds what its keys show and nothing else: no class, no symbol or hidden properties. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return (
    (prototype === null || isBuiltIn(prototype, 'isPrototypeOf', 0)) &&
    Reflect.ownKeys(value).length === Object.keys(value).length
  );
}

/** Whether `value` is of a built-in class itself, not of a subclass, and has no properties of its own. */
function isBare<T extends object>(value: unknown, builtIn: { prototype: T }): value is T {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.getPrototypeOf(value) === builtIn.prototype &&
    Reflect.ownKeys(value).length === 0
  );
}

/** A typed array of a built-in class, or a Node Buffer, without properties of its own. */
function isTypedArray(value: unknown): value is Uint8Array {
  if (!ArrayBuffer.isView(value) || value instanceof DataView) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  const nodeBuffer = (globalThis as { Buffer?: { prototype: object } }).Buffer;
  return (
    (isBuiltIn(Object.getPrototypeOf(prototype), 'subarray', 1) || prototype === nodeBuffer?.prototype) &&
    Reflect.ownKeys(value).length === (value as Uint8Array).length
  );
}

function kindOf(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (typeof value !== 'object' || value === null) return `a ${typeof value}`;
  return `a ${Object.getPrototypeOf(value)?.constructor?.name ?? 'object'}`;
}

function toolGenerationKey(tool: string, scope = ''): string {
  return `${GENERATION_PREFIX}${scope}tool:${tool}`;
}

/** The generation of a call's tool and arguments; none for arguments no entry can be kept under. */
function callGenerationKeys(tool: string, input: unknown, scope = ''): string[] {
  try {
    return [`${GENERATION_PREFIX}${scope}call:${sha256Hex(JSON.stringify({ tool, input: keyByArguments(input) }))}`];
  } catch {
    return [];
  }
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
