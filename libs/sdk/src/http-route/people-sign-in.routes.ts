import {
  escapeHtml,
  LoopbackTokenAuth,
  PEOPLE_SESSION_COOKIE,
  peopleSessionCookie,
  type PeopleSignInRefusal,
} from '@frontmcp/auth';
import { clientAddressKey, getCookie } from '@frontmcp/utils';

import { parseFormBody } from '../auth/flows/form-body.utils';
import {
  getRequestBaseUrl,
  httpRespond,
  HttpRoute,
  HttpRouteContext,
  NO_STORE_HEADERS,
  type HttpOutput,
  type ServerRequest,
} from '../common';
import { SignInLockedError, SignInRefusedError } from '../errors';

export const PEOPLE_CODE_PATH = '/_frontmcp/people/code';
export const PEOPLE_LOGIN_PATH = '/_frontmcp/people/login';
export const PEOPLE_LOGOUT_PATH = '/_frontmcp/people/logout';

const CODE = /^[A-Za-z0-9_-]{1,128}$/;
const SAME_SITE_PATH = /^\/(?![/\\])[^\s]*$/;
/** `same-origin`, not `no-referrer`: the form's POST must carry this page's `Origin`, as `no-referrer` sends `null`. */
const PAGE_HEADERS = { ...NO_STORE_HEADERS, 'Referrer-Policy': 'same-origin' };

function first(value: unknown): string | undefined {
  const item = Array.isArray(value) ? value[0] : value;
  return typeof item === 'string' ? item : undefined;
}

/** Where to go after signing in: a path on this server, never another site. */
function nextPath(value: unknown): string {
  const path = first(value);
  return path !== undefined && SAME_SITE_PATH.test(path) ? path : '/';
}

function bearerToken(request: ServerRequest): string | undefined {
  const match = /^bearer\s+(\S+)$/i.exec(first(request.headers['authorization'])?.trim() ?? '');
  return match?.[1];
}

function clientOf(route: HttpRouteContext): string {
  const address = route.tryGetContext()?.metadata.clientIp;
  return address === undefined ? 'unknown' : clientAddressKey(address);
}

/** Whether the person's browser is on https: the request came over https, or from an https page behind a proxy. */
function isBrowserOnHttps(request: ServerRequest): boolean {
  return (
    getRequestBaseUrl(request).startsWith('https:') || first(request.headers['origin'])?.startsWith('https://') === true
  );
}

function refusal(result: PeopleSignInRefusal): Error {
  return result.reason === 'locked' ? new SignInLockedError() : new SignInRefusedError();
}

function page(title: string, body: string, head = ''): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${head}</head><body>${body}</body></html>`;
}

/** Trades the startup token for a one-time sign-in code, for a CLI or another local process. */
@HttpRoute({ method: 'POST', path: PEOPLE_CODE_PATH, auth: 'public' })
export class PeopleCodeRoute extends HttpRouteContext {
  handle(): HttpOutput {
    const issued = this.get(LoopbackTokenAuth).exchangeToken(bearerToken(this.request), clientOf(this));
    if (!issued.ok) throw refusal(issued);
    const { code, expiresAt } = issued;
    return httpRespond.json(
      { code, expiresAt, loginPath: `${PEOPLE_LOGIN_PATH}?code=${code}` },
      { headers: { ...NO_STORE_HEADERS } },
    );
  }
}

/** The page a sign-in link opens: it posts the code back from this origin, and signs nothing in itself. */
@HttpRoute({ method: 'GET', path: PEOPLE_LOGIN_PATH, auth: 'public' })
export class PeopleLoginPageRoute extends HttpRouteContext {
  handle(): HttpOutput {
    const code = first(this.request.query['code']);
    if (code === undefined || !CODE.test(code)) {
      return {
        kind: 'text',
        status: 400,
        body: 'This sign-in link is not valid. Ask for a new one.',
        contentType: 'text/plain; charset=utf-8',
      };
    }
    const form =
      `<form method="post" action="${PEOPLE_LOGIN_PATH}">` +
      `<input type="hidden" name="code" value="${code}">` +
      `<input type="hidden" name="next" value="${escapeHtml(nextPath(this.request.query['next']))}">` +
      '<button type="submit">Sign in</button></form>';
    return httpRespond.html(page('Sign in', form), 200, PAGE_HEADERS);
  }
}

/** Spends a one-time code for an HttpOnly, SameSite=Strict session cookie. */
@HttpRoute({ method: 'POST', path: PEOPLE_LOGIN_PATH, auth: 'public' })
export class PeopleLoginRoute extends HttpRouteContext {
  async handle(): Promise<HttpOutput> {
    const fields = parseFormBody(this.request.body);
    const auth = this.get(LoopbackTokenAuth);
    const session = auth.exchangeCode(first(fields['code']), clientOf(this));
    if (!session.ok) throw refusal(session);
    await auth.flush();
    const next = escapeHtml(nextPath(fields['next']));
    const cookie = peopleSessionCookie(session.cookieValue, {
      path: auth.options.cookiePath,
      secure: auth.options.cookieSecure === true || isBrowserOnHttps(this.request),
      maxAgeMs: auth.options.sessionTtlMs,
    });
    const signedIn = page(
      'Signed in',
      `<a href="${next}">Continue</a>`,
      `<meta http-equiv="refresh" content="0;url=${next}">`,
    );
    return { ...httpRespond.html(signedIn, 200, PAGE_HEADERS), cookies: [cookie] };
  }
}

/** Where sign-out is served: under the cookie's `Path`, so the browser sends it the session cookie. */
export function peopleLogoutPath(cookiePath: string): string {
  let end = cookiePath.length;
  while (end > 0 && cookiePath[end - 1] === '/') end--;
  return `${cookiePath.slice(0, end)}${PEOPLE_LOGOUT_PATH}`;
}

/** Ends the session of the request's cookie, on every server that shares its store, and clears the cookie. */
class PeopleLogoutHandler extends HttpRouteContext {
  async handle(): Promise<HttpOutput> {
    const auth = this.get(LoopbackTokenAuth);
    auth.endSession(getCookie(this.request.headers['cookie'], PEOPLE_SESSION_COOKIE));
    await auth.flush();
    const next = escapeHtml(nextPath(parseFormBody(this.request.body)['next']));
    const cleared = peopleSessionCookie('', {
      path: auth.options.cookiePath,
      secure: auth.options.cookieSecure === true || isBrowserOnHttps(this.request),
      maxAgeMs: 0,
    });
    const signedOut = page('Signed out', `<p>Signed out.</p><a href="${next}">Continue</a>`);
    return { ...httpRespond.html(signedOut, 200, PAGE_HEADERS), cookies: [cleared] };
  }
}

/** The sign-out route of people auth whose cookie has the `Path` `cookiePath` (see {@link peopleLogoutPath}). */
export function peopleLogoutRoute(cookiePath: string): typeof PeopleLogoutHandler {
  @HttpRoute({ method: 'POST', path: peopleLogoutPath(cookiePath), auth: 'public' })
  class PeopleLogoutRoute extends PeopleLogoutHandler {}
  return PeopleLogoutRoute;
}

export const PEOPLE_SIGN_IN_ROUTES = [PeopleCodeRoute, PeopleLoginPageRoute, PeopleLoginRoute];
