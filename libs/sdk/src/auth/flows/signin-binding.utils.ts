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
  readBrowserSignins,
  SIGNIN_BINDING_MAX_AGE_SECONDS,
  signinBindingCookieName,
  signinBindingMatches,
  type SigninBinding,
  type UserStoreOwner,
} from '@frontmcp/auth';
import { isSecureRequest } from '@frontmcp/utils';

import { getRequestBaseUrl, ServerRequestTokens, type HttpCookie, type ServerRequest } from '../../common';

/**
 * Path of the binding cookie: `/oauth`, where the OAuth endpoints live, unless
 * the server's issuer or scope carries a path prefix, which the provider
 * callback URL (`<issuer>/oauth/provider/<id>/callback`) and the federated
 * consent form include. Then `/`, so the cookie still reaches them.
 */
export function signinCookiePath(issuer: string, scopePath: string): string {
  let issuerPath: string;
  try {
    issuerPath = new URL(issuer).pathname.replace(/\/+$/, '');
  } catch {
    return '/';
  }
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

function cookieHeaderOf(request: ServerRequest): string | undefined {
  const raw = (request.headers as Record<string, string | string[] | undefined> | undefined)?.['cookie'];
  return Array.isArray(raw) ? raw.join('; ') : raw;
}

/**
 * The cookie that names `owner`, with the earlier sign-ins of the browser, as signed in to this server there: HttpOnly
 * and SameSite=Lax, the `__Host-` cookie over https, otherwise scoped to `path`.
 */
export function browserSigninCookie(
  request: ServerRequest,
  owner: UserStoreOwner,
  secret: string,
  path: string,
): HttpCookie {
  const secure = signinOverHttps(request);
  const earlier = readBrowserSignins(cookieHeaderOf(request), secret, { secure });
  return {
    name: browserSigninCookieName({ secure }),
    value: browserSigninCookieValue(earlier, owner, secret),
    path: secure ? '/' : path,
    httpOnly: true,
    sameSite: 'lax',
    secure,
    maxAge: BROWSER_SIGNIN_MAX_AGE_SECONDS,
  };
}

/** Whether a connect page made for `owner` opens in the browser of `request`: always when links are not `bound`. */
export function requestOpensConnectPage(
  request: ServerRequest,
  bound: boolean,
  owner: UserStoreOwner,
  secret: string,
): boolean {
  const secure = signinOverHttps(request);
  return connectPageOpensIn({ bound, owner, secret, cookieHeader: cookieHeaderOf(request), secure });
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
