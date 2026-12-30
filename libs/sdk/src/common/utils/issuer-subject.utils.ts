import { idTextOf, normalizeIssuer, tenantOf } from '@frontmcp/auth/schemas';
import { sha256Hex } from '@frontmcp/utils';

export { issuerSubjectKey, issuerTenantSubjectKey } from '@frontmcp/auth/schemas';

/** The issuer an in-process entry point names for a user whose own it is not told. */
const IN_PROCESS_ISSUER = 'direct';

/** The issuers in-process entry points name for a user whose own they are not told, the WebMCP plugin's last. */
export const FILLED_IN_ISSUERS: readonly string[] = [IN_PROCESS_ISSUER, 'webmcp'];

/**
 * Whether the subject of an auth info is the one an in-process entry point fills in for a caller a host names without
 * any: with a hash for each such caller it tells apart, without one for the others.
 */
export function isFilledInCaller(authInfo: object | undefined): boolean {
  if (hostSubjectOf(authInfo) !== undefined) return false;
  return /^(direct|anon:webmcp)(:[0-9a-f]{32})?$/.test(callerOf(authInfo)?.sub ?? '');
}

/**
 * The subject of a caller of a direct call or a connected client that is given none: one for each token, since what is
 * kept per user is kept by it, and `direct` for a caller given none either.
 */
export function filledInSubjectOf(caller: object | undefined): string {
  const token = callerOf(caller) ? undefined : asRecord(caller)?.['token'];
  return isNonEmpty(token) ? `direct:${sha256Hex(token).slice(0, 32)}` : 'direct';
}

/** The issuer that named the caller's subject (see {@link subjectIssuerOf}), or '' when the token names none. */
export function resolveIssuer(authInfo: Partial<Record<string, unknown>> | undefined): string {
  return issuerOfSubject(authInfo, userOf(authInfo)?.['iss']);
}

/**
 * The issuer that named the caller's subject, given the `iss` of the claims, or '' when none did. The claims beside a
 * subject a host names are those of another, such as a service: `extra.signInIssuer`, if any, names that subject.
 */
export function issuerOfSubject(authInfo: object | undefined, claimsIssuer: unknown): string {
  const { principalIssuer, signInIssuer } = asRecord(asRecord(authInfo)?.['extra']) ?? {};
  const named = principalIssuer ?? (hostSubjectOf(authInfo) === undefined ? undefined : signInIssuer);
  return subjectIssuerOf(typeof claimsIssuer === 'string' ? claimsIssuer : '', named, signInIssuer);
}

/**
 * The issuer that named a caller's subject, from the `iss` of their token and two fields of `authInfo.extra`:
 *
 * - `principalIssuer`, when it is another issuer than that `iss` (trailing slash aside);
 * - `signInIssuer`, for a user a host names in process whose claims name no issuer;
 * - else that `iss`.
 */
export function subjectIssuerOf(tokenIssuer: string, principalIssuer: unknown, signInIssuer?: unknown): string {
  if (typeof principalIssuer === 'string') {
    const isAnother = principalIssuer !== '' && normalizeIssuer(principalIssuer) !== normalizeIssuer(tokenIssuer);
    return isAnother ? principalIssuer : tokenIssuer;
  }
  const isNamed = tokenIssuer !== '' && !FILLED_IN_ISSUERS.includes(tokenIssuer);
  return !isNamed && isNonEmpty(signInIssuer) ? signInIssuer : tokenIssuer;
}

/**
 * The issuer a caller's subject is kept with: another issuer than the server's own that named it, else the one a
 * host names it with in process (`extra.signInIssuer`); undefined when the subject alone says who the caller is. A
 * token without an `iss` names a user of an issuer without a name: '', which is not the server's own.
 */
export function keptIssuerOf(authInfo: object | undefined): string | undefined {
  const { principalIssuer, signInIssuer } = asRecord(asRecord(authInfo)?.['extra']) ?? {};
  if (typeof principalIssuer === 'string') return principalIssuer;
  return isNonEmpty(signInIssuer) ? signInIssuer : undefined;
}

/** Whether two issuers a subject is kept with are one: a final slash aside, and none matches only none. */
export function isSameIssuer(left: string | undefined, right: string | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return normalizeIssuer(left) === normalizeIssuer(right);
}

/** What a caller's subject was named with; it names a person only together with both. */
export interface SubjectNaming {
  /** The issuer that named it, or '' when none did (see {@link resolveIssuer}). */
  issuer: string;
  /** That issuer, unless the caller is a user of the server's own whom the subject alone names ({@link keptIssuerOf}). */
  keptIssuer?: string;
  /** The caller's tenant (`auth.tenant`). */
  tenant?: string;
}

/** Who a caller is. */
export interface CallerName extends SubjectNaming {
  /** The subject, an anonymous one (`anon:…`) included. */
  sub: string;
  /** Set when only a client id names the caller, which may be the id of an application its users share. */
  isClientId?: true;
}

/**
 * Who the caller of an auth info is, for everything that is kept per user: approvals, memory, credentials, secrets, job
 * runs, cached and stored results. The subject is `extra.userId`, else `extra.sub`, else the one of `user`; the client
 * id, which may name an application, only without one. An empty id is none, and a number is its text.
 *
 * @returns The caller; undefined when the auth info has no subject
 */
export function callerOf(authInfo: object | undefined): CallerName | undefined {
  const named = hostSubjectOf(authInfo) ?? idTextOf(userOf(authInfo)?.['sub']);
  const sub = named ?? idTextOf(asRecord(authInfo)?.['clientId']);
  if (sub === undefined) return undefined;
  return { sub, ...namingOf(authInfo), ...(named === undefined && { isClientId: true }) };
}

/**
 * Whether the claims of an auth info are those of its caller. A user a host names beside them is another one when the
 * subject differs, and when the claims name another issuer than the host does.
 */
export function claimsNameCaller(authInfo: object | undefined): boolean {
  const { sub, iss } = userOf(authInfo) ?? {};
  const caller = callerOf(authInfo);
  if (!caller || idTextOf(sub) !== caller.sub) return false;
  if (hostSubjectOf(authInfo) === undefined || !isNonEmpty(iss) || FILLED_IN_ISSUERS.includes(iss)) return true;
  return normalizeIssuer(iss) === normalizeIssuer(caller.issuer);
}

/** The auth info a host writes for a caller: its ids are typed as text, whatever the host gives at run time. */
export interface HostAuthInfo {
  clientId?: string;
  user?: { sub?: string };
  extra?: Record<string, unknown>;
}

/**
 * An auth info with its user where every part of the server reads them: as `user`, also when a host gives `extra.user`
 * alone, with the subject and the client id as the text they are typed as, also when it gives numbers.
 */
export function withPlainUser<Info extends HostAuthInfo>(authInfo: Info): Info {
  const { user: given, clientId } = authInfo;
  const user = userOf(authInfo);
  const [sub, client] = [user?.['sub'], clientId].map((id) => idTextOf(id) ?? id);
  if (user === given && sub === user?.['sub'] && client === clientId) return authInfo;
  return { ...authInfo, ...(user && { user: { ...user, sub } }), ...(client !== undefined && { clientId: client }) };
}

/** What an auth info says its caller was named with, for a store that reads the subject elsewhere. */
export function namingOf(authInfo: object | undefined): SubjectNaming {
  const keptIssuer = keptIssuerOf(authInfo);
  const tenant = tenantOf(authInfo);
  return {
    issuer: resolveIssuer(asRecord(authInfo)),
    ...(keptIssuer !== undefined && { keptIssuer }),
    ...(tenant !== undefined && { tenant }),
  };
}

/** The user a host names beside the `user` of the auth info, who may be a service that acts for them. */
export function hostSubjectOf(authInfo: object | undefined): string | undefined {
  const extra = asRecord(asRecord(authInfo)?.['extra']);
  return idTextOf(extra?.['userId']) ?? idTextOf(extra?.['sub']);
}

/**
 * What tells the callers a host names in-process apart: who they are ({@link callerOf}), a user of the server's own
 * with its `iss` or without one, else their token and their tenant; undefined for nobody. It takes the auth info
 * `withHostIssuer()` gives. A session id holds its hash, never the key.
 */
export function inProcessCallerKey(authInfo: object | undefined): string | undefined {
  const caller = callerOf(authInfo);
  if (caller) return JSON.stringify([caller.keptIssuer ?? null, caller.tenant ?? null, caller.sub]);
  const given = asRecord(authInfo)?.['token'];
  const token = isNonEmpty(given) ? given : undefined;
  const tenant = tenantOf(authInfo);
  if (tenant !== undefined) return JSON.stringify([token ?? null, tenant]);
  return token && JSON.stringify([token]);
}

function isNonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/** The user of an auth info, whom an entry point puts beside the token or in `extra`. */
function userOf(authInfo: object | undefined): Record<string, unknown> | undefined {
  const info = asRecord(authInfo);
  return asRecord(info?.['user']) ?? asRecord(asRecord(info?.['extra'])?.['user']);
}

/** The value as a plain record, or undefined when it is not an object. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}
