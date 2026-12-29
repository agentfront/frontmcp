/**
 * The HTTP side of the sign-in binding (see `createSigninBinding` in
 * `@frontmcp/auth`): the cookie `/oauth/authorize` sets, and the check the
 * callbacks run before resuming a sign-in.
 */
import {
  BROWSER_SIGNIN_MAX_AGE_SECONDS,
  browserSigninCookieName,
  browserSigninCookieValue,
  connectPageOpensIn,
  createSigninBinding,
  credentialUserOwner,
  isSameOwner,
  readBrowserSignins,
  SIGNIN_BINDING_MAX_AGE_SECONDS,
  signinBindingCookieName,
  signinBindingMatches,
  tokenTenantOf,
  type ExistingGrant,
  type SigninBinding,
  type TokenTenantOptions,
  type UserStoreOwner,
} from '@frontmcp/auth';
import { isSecureRequest } from '@frontmcp/utils';

import { getRequestBaseUrl, ServerRequestTokens, type HttpCookie, type ServerRequest } from '../../common';
import type { ConsentMetadata, LocalPrimaryAuth, UserInfo } from '../instances/instance.local-primary-auth';

/**
 * Path of the binding cookie: `/oauth`, where the OAuth endpoints live, unless
 * the server's issuer or scope carries a path prefix, which the provider
 * callback URL (`<issuer>/oauth/provider/<id>/callback`) and the federated
 * consent form include. Then `/`, so the cookie still reaches them.
 */
export function signinCookiePath(issuer: string, scopePath: string): string {
  let issuerPath: string;
  try {
    // eslint-disable-next-line regexp/no-super-linear-move -- the issuer comes from the server's own config
    issuerPath = new URL(issuer).pathname.replace(/\/+$/, '');
  } catch {
    return '/';
  }
  // eslint-disable-next-line regexp/no-super-linear-move -- the scope path comes from the server's own config
  return issuerPath === '' && scopePath.replace(/\/+$/, '') === '' ? '/oauth' : '/';
}

/**
 * Whether the browser reached this request over https. The binding cookie is then a `__Host-`
 * cookie (`Secure`, `Path=/`, no `Domain`), which no other host can set in the browser.
 */
export function signinOverHttps(request: ServerRequest): boolean {
  if (isSecureRequest(request as unknown as Parameters<typeof isSecureRequest>[0])) return true;
  if (getRequestBaseUrl(request).startsWith('https:')) return true;
  const webRequest = (request as unknown as Record<PropertyKey, unknown>)[ServerRequestTokens.webRequest];
  return webRequest instanceof Request && webRequest.url.startsWith('https:');
}

/**
 * The binding for a new sign-in started by `request`: named `__Host-…` when the browser came over
 * https (see {@link signinOverHttps}).
 */
export function createRequestSigninBinding(request: ServerRequest, pendingAuthId: string): SigninBinding {
  return createSigninBinding(pendingAuthId, { secure: signinOverHttps(request) });
}

/**
 * The cookie that gives the browser its binding: HttpOnly and SameSite=Lax. Over https it is the
 * `__Host-` cookie, so `Secure` with `Path=/` (the prefix requires both); otherwise it is scoped to `path`.
 */
export function signinBindingCookie(request: ServerRequest, binding: SigninBinding, path: string): HttpCookie {
  const secure = signinOverHttps(request);
  return {
    name: binding.cookieName,
    value: binding.value,
    path: secure ? '/' : path,
    httpOnly: true,
    // Lax, not Strict: the upstream provider returns the browser with a
    // cross-site top-level GET, which must carry the cookie.
    sameSite: 'lax',
    secure,
    maxAge: SIGNIN_BINDING_MAX_AGE_SECONDS,
  };
}

/** A `Set-Cookie` that removes the binding cookie of `pendingAuthId` once its sign-in is over. */
export function clearedSigninBindingCookie(request: ServerRequest, pendingAuthId: string, path: string): HttpCookie {
  const secure = signinOverHttps(request);
  return {
    name: signinBindingCookieName(pendingAuthId, { secure }),
    value: '',
    path: secure ? '/' : path,
    httpOnly: true,
    sameSite: 'lax',
    secure,
    maxAge: 0,
  };
}

/**
 * Whether `request` comes from the browser that started the sign-in `pendingAuthId` (its binding hash
 * is `hash`). Over https only the `__Host-` cookie counts: a same-named cookie without the prefix may
 * have been planted by a sibling host.
 */
export function requestHoldsSigninBinding(
  request: ServerRequest,
  pendingAuthId: string,
  hash: string | undefined,
): boolean {
  return signinBindingMatches(cookieHeaderOf(request), pendingAuthId, hash, { secure: signinOverHttps(request) });
}

/**
 * The tenant of a browser sign-in's user: `auth.tenant`, read from the claims of the token it mints, with its `aud`, the
 * resource the grant is for. None when another issuer named the user and may not name the tenant.
 */
export function signedInTenantOf(
  localAuth: Pick<LocalPrimaryAuth, 'options' | 'issuerFor' | 'accessTokenClaims' | 'otherSubjectIssuer'>,
  request: ServerRequest,
  user: UserInfo,
  scopes: string[],
  token: { audience?: string; consentMetadata?: ConsentMetadata } = {},
): string | undefined {
  const tenantOptions = localAuth.options as TokenTenantOptions | undefined;
  if (tenantOptions?.tenant === undefined) return undefined;
  const claims = {
    ...localAuth.accessTokenClaims(user, scopes, token.consentMetadata, () => undefined),
    iss: localAuth.issuerFor(request),
    ...(token.audience !== undefined && { aud: token.audience }),
  };
  return tokenTenantOf(claims, tenantOptions, localAuth.otherSubjectIssuer(user.subjectIssuer)).tenant;
}

/**
 * Who a browser sign-in signs in, as the access token it mints names them to each per-user store (`resolveRequestSub`):
 * with a tenant ({@link signedInTenantOf}), the qualified user of the other issuer (else the token's), the tenant and the
 * subject; without one, a user of another issuer with that issuer, else the subject under the scope's `userStoreIssuer`,
 * else the subject alone.
 */
export function signedInOwnerOf(
  localAuth: Parameters<typeof signedInTenantOf>[0] & Partial<Pick<LocalPrimaryAuth, 'userStoreIssuer'>>,
  request: ServerRequest,
  user: UserInfo,
  scopes: string[],
  token: { audience?: string; consentMetadata?: ConsentMetadata } = {},
): UserStoreOwner {
  const principalIssuer = localAuth.otherSubjectIssuer(user.subjectIssuer);
  const tenantId = signedInTenantOf(localAuth, request, user, scopes, token);
  return credentialUserOwner({
    sub: user.sub,
    ...(tenantId !== undefined && { issuer: principalIssuer ?? localAuth.issuerFor(request), tenantId }),
    principalIssuer: principalIssuer ?? localAuth.userStoreIssuer,
  });
}

/**
 * Where the provider tokens of the grant an "authorize this app" link expands are kept, when `signedIn` is the user who
 * holds it, with their issuer and tenant; undefined for anyone else, whose token gets none of them.
 */
export function expandedAuthorizationId(
  grant: ExistingGrant | undefined,
  signedIn: UserStoreOwner,
): string | undefined {
  return grant && isSameOwner(grant.owner, signedIn) ? grant.authorizationId : undefined;
}

/**
 * The cookie that names `owner` (with their tenant, for a user of a tenant), with the earlier sign-ins of the browser,
 * as signed in to this server (`serverName`) there (#1694): HttpOnly and SameSite=Lax, the `__Host-` cookie over https, otherwise
 * scoped to `path`.
 */
export function browserSigninCookie(
  request: ServerRequest,
  owner: UserStoreOwner,
  secret: string,
  path: string,
  serverName?: string,
): HttpCookie {
  const secure = signinOverHttps(request);
  const earlier = readBrowserSignins(cookieHeaderOf(request), secret, { secure });
  return {
    name: browserSigninCookieName({ secure }),
    value: browserSigninCookieValue(earlier, owner, secret, Date.now(), serverName),
    path: secure ? '/' : path,
    httpOnly: true,
    sameSite: 'lax',
    secure,
    maxAge: BROWSER_SIGNIN_MAX_AGE_SECONDS,
  };
}

/**
 * Whether a connect page for `owner` opens in the browser that sent `request`: on a server that binds connect links
 * (`bound`), only where `owner` signed in (see {@link browserSigninCookie}).
 */
export function requestOpensConnectPage(
  request: ServerRequest,
  bound: boolean,
  owner: UserStoreOwner | undefined,
  secret: string,
  serverName?: string,
): boolean {
  return connectPageOpensIn({
    bound,
    owner,
    secret,
    serverName,
    cookieHeader: cookieHeaderOf(request),
    secure: signinOverHttps(request),
  });
}

function cookieHeaderOf(request: ServerRequest): string | undefined {
  const raw = (request.headers as Record<string, string | string[] | undefined> | undefined)?.['cookie'];
  return Array.isArray(raw) ? raw.join('; ') : raw;
}

/** `output` with `cookie` added to the cookies it sets. */
export function withCookie<T extends { cookies?: HttpCookie[] }>(output: T, cookie: HttpCookie): T {
  return { ...output, cookies: [...(output.cookies ?? []), cookie] };
}

/** The error text for a sign-in resumed without its binding cookie. */
export const SIGNIN_BINDING_REFUSED =
  'This sign-in was started in another browser, or at another address. Start it again from the app.';

/** The answer to a sign-in continued at another app than the one whose authorize endpoint started it. */
export const SIGNED_IN_ELSEWHERE = 'This sign-in was started at another app. Please start it again from this app.';

/** The answer to an "authorize this app" link signed in as another user than the one it was made for. */
export const INCREMENTAL_OTHER_USER =
  'This link adds an app for another account than the one you signed in with. Start again from your client, and ' +
  'sign in with the account the link was made for.';

/** The answer when the sign-in's subject was made up for that sign-in alone, so no link can match it. */
export const INCREMENTAL_SESSION_SUBJECT =
  'This server gives every sign-in a new account id, so it cannot tell that you are the account this link was made ' +
  "for. Its authenticate() must return sub, or login.subject must use strategy 'per-account'; then start again from " +
  'your client.';
