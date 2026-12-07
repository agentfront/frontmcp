/**
 * Which users signed in to this server in a browser (#1694).
 *
 * At the end of a browser sign-in (local and remote mode), the server gives the browser an HttpOnly cookie that names
 * the users who signed in there, each until an expiry, signed with the server's secret. A connect link names the user
 * it was made for; its page opens only in a browser whose cookie names that user, so a link that reaches anyone else
 * (through the model, a log, or a phishing message) can't be used to read or plant a credential.
 *
 * Over https it is a `__Host-` cookie (`Secure`, `Path=/`, no `Domain`), which a sibling host can't set.
 */
import { base64urlDecode, base64urlEncode, getCookie, signData, verifyData } from '@frontmcp/utils';

import type { SigninBindingCookieOptions } from './signin-binding';

/** Name of the browser sign-in cookie over http. */
export const BROWSER_SIGNIN_COOKIE = 'frontmcp_browser';

/** Name of the browser sign-in cookie over https. */
export const BROWSER_SIGNIN_SECURE_COOKIE = `__Host-${BROWSER_SIGNIN_COOKIE}`;

/** How long a sign-in counts in the browser it happened in: 30 days, as long as the refresh tokens of the sign-in. */
export const BROWSER_SIGNIN_MAX_AGE_SECONDS = 30 * 24 * 3600;

/** How many users one browser's cookie names at most: the latest sign-ins. */
export const BROWSER_SIGNIN_MAX_USERS = 5;

const BROWSER_SIGNIN_KIND = 'browser-signin';

/** A user who signed in in the browser, and until when that counts (epoch milliseconds). */
export interface BrowserSignin {
  sub: string;
  exp: number;
}

/** The cookie's name for a browser that reaches the server as `options` says. */
export function browserSigninCookieName(options: SigninBindingCookieOptions = {}): string {
  return options.secure ? BROWSER_SIGNIN_SECURE_COOKIE : BROWSER_SIGNIN_COOKIE;
}

/** The unexpired sign-ins a `Cookie` header's browser sign-in cookie names, when this server signed it. */
export function readBrowserSignins(
  cookieHeader: string | undefined,
  secret: string,
  options: SigninBindingCookieOptions = {},
  now: number = Date.now(),
): BrowserSignin[] {
  const value = getCookie(cookieHeader, browserSigninCookieName(options));
  if (!value) return [];
  let signed: string;
  try {
    signed = new TextDecoder().decode(base64urlDecode(value));
  } catch {
    return [];
  }
  const payload = verifyData<{ kind?: unknown; users?: unknown }>(signed, { secret });
  if (payload?.kind !== BROWSER_SIGNIN_KIND || !Array.isArray(payload.users)) return [];
  return (payload.users as Partial<BrowserSignin>[]).filter(
    (user): user is BrowserSignin =>
      typeof user?.sub === 'string' && Number.isFinite(user.exp) && (user.exp as number) > now,
  );
}

/** The cookie value naming `sub` first, then the earlier sign-ins it keeps, at most {@link BROWSER_SIGNIN_MAX_USERS}. */
export function browserSigninCookieValue(
  earlier: BrowserSignin[],
  sub: string,
  secret: string,
  now: number = Date.now(),
): string {
  const users = [
    { sub, exp: now + BROWSER_SIGNIN_MAX_AGE_SECONDS * 1000 },
    ...earlier.filter((user) => user.sub !== sub),
  ].slice(0, BROWSER_SIGNIN_MAX_USERS);
  return base64urlEncode(new TextEncoder().encode(signData({ kind: BROWSER_SIGNIN_KIND, users }, { secret })));
}

/** Whether the browser of a `Cookie` header signed in to this server as `sub`. */
export function browserSignedInAs(
  cookieHeader: string | undefined,
  sub: string,
  secret: string,
  options: SigninBindingCookieOptions = {},
): boolean {
  return readBrowserSignins(cookieHeader, secret, options).some((user) => user.sub === sub);
}
