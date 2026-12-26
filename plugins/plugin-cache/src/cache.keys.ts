import {
  callerOf,
  isAnonymousSubject,
  resolvePrincipal,
  subjectIssuerOf,
  tenantOf,
  type FrontMcpContext,
} from '@frontmcp/sdk';
import { NAMESPACED_NAME_SEPARATOR, namespacedName, sha256Hex, trimTrailing } from '@frontmcp/utils';

import { CachePluginConfigurationError } from './cache.errors';
import type { CacheInvalidation } from './cache.types';

type CallerUser = FrontMcpContext['authInfo']['user'];

/** What a caller's identity is read from: the call's auth info, and the request's verified session. */
export interface CallerSource {
  authInfo?: { extra?: Record<string, unknown>; clientId?: string; token?: string; user?: CallerUser };
  verifiedSessionId?: string;
}

/** The parts of a cached call its generation keys are built from. */
export interface CachedCall {
  /** The tool's name as declared. */
  toolName: string;
  /** The tool's name with its app's id: `<app id>.<tool name>`. */
  toolFullName: string;
  input: unknown;
  /** The identities whose invalidation drops the entry ({@link CallerIdentity.invalidatedWith}); none for a shared one. */
  callers: readonly string[];
  tags: readonly string[];
}

const GENERATION_PREFIX = 'generation:';

/** Marks the generations of a tool by its name in every app. */
const ANY_APP = 'any-app:';

/** The issuers that direct calls and clients, and the WebMCP plugin, name for a caller whose own the host does not. */
const IN_PROCESS_ISSUERS: readonly unknown[] = ['direct', 'webmcp'];

/** Whom a caller's cache entries belong to, and what drops them. */
export interface CallerIdentity {
  /** What the key of an entry holds. */
  identity: string;
  /**
   * The identities whose invalidation drops the caller's entries, the first one being what an invalidation of this
   * caller renews: for a user a host names, the user in every session, as where their client id is their own, and for a
   * caller without an id, the identity.
   * A change to credentials may name the session alone, so an entry kept under more than the session has it too, or the
   * user alone, so an entry of a direct caller known by its token has the subject filled in for it.
   */
  invalidatedWith: readonly [string, ...string[]];
  /** Whether the identity holds what a host gives a caller in process, such as a token, beside or without an id. */
  isGivenByHost: boolean;
}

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
 *
 * For a request the SDK verified, the client id is the subject. A host may give an in-process connection
 * (`setAuthInfo({ token, clientId, user })`) less or something else, and another caller later:
 * - a user beside the `clientId` of their application, or without one: the entry belongs to that user with that client
 *   and token, in the session, since a subject whose issuer the host need not name can't share entries between sessions
 * - a `clientId` without a user: it names the application, so the entry belongs to it with that token
 * - no id: the entry belongs to the token and the tenant, in the session, which two connections may have in common
 */
export function identifyCaller({ authInfo, verifiedSessionId }: CallerSource): CallerIdentity | undefined {
  const issuer = verifiedIssuerOf(authInfo);
  const tenant = tenantOf(authInfo);
  const identityOf = (kind: 'user' | 'client', id: unknown) => subjectIdentity(kind, id, issuer, tenant);

  // The user a host names beside the auth info's own, by the rule of `callerOf()`
  const { userId, sub } = authInfo?.extra ?? {};
  const subject = callerOf({ extra: { userId, sub } })?.sub;
  // An `anon:` id is minted per request or per session, so it names no one; the session below still can.
  if (!isAnonymousSubject(subject)) return known(identityOf('user', subject));
  const clientId = authInfo?.clientId;
  const user = authInfo?.user ?? (authInfo?.extra?.['user'] as CallerUser);
  // Stateless, per-request and unaccepted client session ids identify no one; only a verified session does.
  const session = verifiedSessionId ? (`session:${verifiedSessionId}` as const) : undefined;

  const isIdentified = hasId(clientId, user);
  const tokenAlone = isIdentified ? undefined : tokenIdentityOf({ authInfo });
  // A direct caller known by its token has credentials under the subject filled in for it, so the entries go with them
  const filledIn = isAnonymousSubject(user?.sub) ? undefined : identityOf('client', user?.sub);
  if (tokenAlone !== undefined) return session && given({ session, tenant, token: tokenAlone }, [session, filledIn]);
  const client = isAnonymousSubject(clientId) ? undefined : clientId;
  if (!isAnonymousSubject(user?.sub) && user?.sub !== client) {
    if (session === undefined) return undefined;
    const parts = { session, client, user: identityOf('user', user?.sub), token: tokenIdentityOf({ authInfo }) };
    // Invalidated by the name the user has where the client id is their own
    return given(parts, [session], identityOf('client', user?.sub));
  }
  if (client !== undefined) {
    const token = client === user?.sub ? undefined : tokenIdentityOf({ authInfo });
    const named = identityOf('client', client);
    return token === undefined ? known(named) : given({ client: named, token }, [session]);
  }
  if (session === undefined) return undefined;
  return isIdentified || tenant === undefined ? known(session) : given({ session, tenant }, [session]);
}

/** The identity a caller's entries are kept under (see {@link identifyCaller}). */
export function callerIdentityOf(caller: CallerSource): string | undefined {
  return identifyCaller(caller)?.identity;
}

function known(identity: string): CallerIdentity {
  return { identity, invalidatedWith: [identity], isGivenByHost: false };
}

function given(
  parts: Record<string, string | undefined>,
  others: ReadonlyArray<string | undefined>,
  user?: string,
): CallerIdentity {
  const identity = JSON.stringify(parts);
  const names = others.filter((name): name is string => name !== undefined);
  return { identity, invalidatedWith: [user ?? identity, ...names], isGivenByHost: true };
}

/**
 * Whether a caller without a subject in `extra` has an id. `direct`, and an anonymous id beside an in-process issuer or
 * `anon:webmcp`, is filled in by an in-process entry point for a caller the host gives none ({@link isFilledIn}). Another
 * anonymous id is one of a verified request, whose client id and subject are the same.
 */
function hasId(clientId: string | undefined, user: CallerUser): boolean {
  if ([clientId, user?.sub].some((id) => !isAnonymousSubject(id) && !isFilledIn(id))) return true;
  if (typeof clientId !== 'string' || clientId !== user?.sub || clientId === '') return false;
  return isAnonymousSubject(clientId) && !isFilledIn(clientId) && !IN_PROCESS_ISSUERS.includes(user.iss);
}

/** Whether an id is the one an entry point fills in, with a hash for a caller it tells apart by the token or tenant. */
function isFilledIn(id: unknown): boolean {
  return typeof id === 'string' && /^(direct|anon:webmcp)(:[0-9a-f]{32})?$/.test(id);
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
export function generationKeysOfCall({ toolName, toolFullName, input, callers, tags }: CachedCall): string[] {
  return [
    toolGenerationKey(toolFullName),
    toolGenerationKey(toolName, ANY_APP),
    ...callGenerationKeys(toolFullName, input),
    ...callGenerationKeys(toolName, input, ANY_APP),
    ...callers.map(callerGenerationKey),
    ...tags.map(tagGenerationKey),
  ];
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
  const issuer = user.issuer || user.principalIssuer;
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

/**
 * The issuer that named the caller's subject (see `subjectIssuerOf`), or undefined when the token names none. It is the
 * issuer `callerOf()` names, but kept entries are keyed by the `iss` of `authInfo.claims` too, which `callerOf()` leaves
 * out, as they are by the client id a user has beside them. The claims beside a user a host names in `extra` name another,
 * so `extra.signInIssuer`, if any, is that user's.
 */
function verifiedIssuerOf(authInfo: unknown): string | undefined {
  const info = authInfo as Partial<Record<string, unknown>> | undefined;
  const { principalIssuer, signInIssuer, user, userId, sub } = (info?.['extra'] ?? {}) as Record<string, unknown>;
  const tokenIssuer = resolvePrincipal(info).claims['iss'] ?? (user as { iss?: unknown } | undefined)?.iss;
  const named = principalIssuer ?? (callerOf({ extra: { userId, sub } }) && signInIssuer);
  const issuer = subjectIssuerOf(typeof tokenIssuer === 'string' ? tokenIssuer : '', named, signInIssuer);
  // '' is the issuer of a token without an `iss`, which has no name; a user no issuer names has none
  return issuer || (principalIssuer === '' ? '' : undefined);
}

/**
 * A signed-in caller's identity: `<kind>:<subject>`, paired with the issuer of its token when the token names one,
 * since a subject is unique only within its issuer, and with its tenant when the server sets `auth.tenant`. The issuer is
 * the same with a trailing slash and without one, as for approvals and credentials.
 */
function subjectIdentity(
  kind: 'user' | 'client',
  subject: unknown,
  issuer: string | undefined,
  tenant: string | undefined,
): string {
  const identity = `${kind}:${subject}`;
  const name = issuer && trimTrailing(issuer, '/');
  // With a tenant a user no issuer names has '' there, so an issuer without a name is null
  if (tenant !== undefined) return JSON.stringify({ issuer: name === '' ? null : (name ?? ''), tenant, identity });
  return name === undefined ? identity : JSON.stringify([name, identity]);
}
