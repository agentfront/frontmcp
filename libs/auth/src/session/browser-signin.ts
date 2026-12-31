/**
 * Which users signed in to this server in a browser (#1694).
 *
 * At the end of a browser sign-in (local and remote mode), the server gives the browser an HttpOnly cookie that names
 * the users who signed in there, each with the server's `info.name` and until an expiry, signed with the server's secret.
 * Servers on one host share the cookie, and each counts only its own sign-ins. A user of a tenant (`auth.tenant`)
 * is named with their issuer and tenant, so the same subject in another tenant is another user. A connect link names
 * the user it was made for; its page opens only in a browser whose cookie names that user, so a link that reaches
 * anyone else (through the model, a log, or a phishing message) can't be used to read or plant a credential.
 *
 * Over https it is a `__Host-` cookie (`Secure`, `Path=/`, no `Domain`), which a sibling host can't set.
 */
import { base64urlDecode, base64urlEncode, getCookie, signData, verifyData } from '@frontmcp/utils';

import { isSameOwner, qualifiedUser, type UserStoreOwner } from '../utils/user-store-owner';
import type { SigninBindingCookieOptions } from './signin-binding';

/** Name of the browser sign-in cookie over http. */
export const BROWSER_SIGNIN_COOKIE = 'frontmcp_browser';

/** Name of the browser sign-in cookie over https. */
export const BROWSER_SIGNIN_SECURE_COOKIE = `__Host-${BROWSER_SIGNIN_COOKIE}`;

/** How long a sign-in counts in the browser it happened in: 30 days, as long as the refresh tokens of the sign-in. */
export const BROWSER_SIGNIN_MAX_AGE_SECONDS = 30 * 24 * 3600;

/** How many users one browser's cookie names at most: the latest sign-ins. */
export const BROWSER_SIGNIN_MAX_USERS = 5;

/** The most bytes a browser keeps for one cookie's name and value together (RFC 6265 §6.1, Chromium's limit). */
export const BROWSER_SIGNIN_COOKIE_MAX_BYTES = 4096;

const BROWSER_SIGNIN_KIND = 'browser-signin';

/** A user who signed in in the browser, and until when that counts (epoch milliseconds). */
export interface BrowserSignin {
  sub: string;
  /** The subject with its issuer and tenant, for a user of a tenant. */
  qualified?: string;
  /** The `info.name` of the server the user signed in to. */
  server?: string;
  exp: number;
}

function ownerOfSignin({ sub, qualified }: BrowserSignin): UserStoreOwner {
  return qualified === undefined ? sub : qualifiedUser(sub, qualified);
}

/** The cookie's name for a browser that reaches the server as `options` says. */
export function browserSigninCookieName(options: SigninBindingCookieOptions = {}): string {
  return options.secure ? BROWSER_SIGNIN_SECURE_COOKIE : BROWSER_SIGNIN_COOKIE;
}

/** The unexpired sign-ins a `Cookie` header's browser sign-in cookie names, to any server that signs with `secret`. */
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
      typeof user?.sub === 'string' &&
      (user.qualified === undefined || typeof user.qualified === 'string') &&
      (user.server === undefined || typeof user.server === 'string') &&
      Number.isFinite(user.exp) &&
      (user.exp as number) > now,
  );
}

/**
 * The cookie value naming `owner`, signed in to `serverName`, first, then the earlier sign-ins it keeps: at most {@link BROWSER_SIGNIN_MAX_USERS},
 * fewer when the oldest must go for the cookie to fit {@link BROWSER_SIGNIN_COOKIE_MAX_BYTES}.
 */
export function browserSigninCookieValue(
  earlier: BrowserSignin[],
  owner: UserStoreOwner,
  secret: string,
  now: number = Date.now(),
  serverName?: string,
): string {
  const exp = now + BROWSER_SIGNIN_MAX_AGE_SECONDS * 1000;
  const names = typeof owner === 'string' ? { sub: owner } : { sub: owner.sub, qualified: owner.qualified };
  const latest: BrowserSignin = { ...names, server: serverName, exp };
  const others = earlier.filter((user) => user.server !== serverName || !isSameOwner(ownerOfSignin(user), owner));
  const users = [latest, ...others].slice(0, BROWSER_SIGNIN_MAX_USERS);
  const encode = () =>
    base64urlEncode(new TextEncoder().encode(signData({ kind: BROWSER_SIGNIN_KIND, users }, { secret })));
  let value = encode();
  while (users.length > 1 && BROWSER_SIGNIN_SECURE_COOKIE.length + value.length > BROWSER_SIGNIN_COOKIE_MAX_BYTES) {
    users.pop();
    value = encode();
  }
  return value;
}

/** Whether the browser of a `Cookie` header signed in to `serverName` as `owner`, with its tenant when it has one. */
export function browserSignedInAs(
  cookieHeader: string | undefined,
  owner: UserStoreOwner,
  secret: string,
  options: SigninBindingCookieOptions & { serverName?: string } = {},
): boolean {
  return readBrowserSignins(cookieHeader, secret, options).some(
    (user) => user.server === options.serverName && isSameOwner(ownerOfSignin(user), owner),
  );
}

/** What decides whether a connect page opens in the browser that asked for it. */
export interface ConnectPageBrowser extends SigninBindingCookieOptions {
  /** Whether the server binds connect links to the browser their user signed in with (`requiresSignedInBrowser`). */
  bound: boolean;
  /** Whose credential the page keeps; undefined for a user no browser sign-in on this server names. */
  owner: UserStoreOwner | undefined;
  cookieHeader: string | undefined;
  secret: string;
  /** The server's `info.name`: a sign-in to another server does not count. */
  serverName?: string;
}

/** Whether a connect page opens in a browser: always on a server that binds no link, else only where its owner signed in. */
export function connectPageOpensIn(browser: ConnectPageBrowser): boolean {
  const { bound, owner, cookieHeader, secret, secure, serverName } = browser;
  if (!bound) return true;
  return owner !== undefined && secret !== '' && browserSignedInAs(cookieHeader, owner, secret, { secure, serverName });
}
