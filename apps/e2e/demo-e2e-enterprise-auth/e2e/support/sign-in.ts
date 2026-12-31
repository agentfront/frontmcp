import { randomUUID } from 'node:crypto';

import { generateCodeVerifier, sha256Base64url } from '@frontmcp/utils';

import { browserFetch, clearBrowserCookies } from '../../../demo-e2e-remote-proxy/e2e/browser-fetch';
import { askForToken, type ServerAddresses, type TokenAnswer } from './mcp-server';

export const REDIRECT_URI = 'http://127.0.0.1:5555/callback';

/** A sign-in some client starts: the address it opens, and its token request for the code that comes back. */
export function newSignIn(server: ServerAddresses, clientId: string) {
  const verifier = generateCodeVerifier();
  const start = new URL(String(server.metadata['authorization_endpoint']));
  start.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: sha256Base64url(verifier),
    code_challenge_method: 'S256',
    state: randomUUID(),
    resource: server.url,
  }).toString();

  const redeem = (back: URL, authentication: Record<string, string> = {}): Promise<TokenAnswer> => {
    const code = back.searchParams.get('code');
    if (!code) throw new Error(`the sign-in ended with ${back.search}`);
    return askForToken(server.tokenEndpoint, {
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
      ...authentication,
    });
  };
  return { start, redeem };
}

/**
 * Sign in at an MCP server whose people come from an identity provider, in a browser of their own: follow the
 * redirects to the provider and back, approve the client, and redeem the code.
 */
export async function signInThroughProvider(server: ServerAddresses, clientId = 'desk-app'): Promise<TokenAnswer> {
  clearBrowserCookies();
  const { start, redeem } = newSignIn(server, clientId);
  return redeem(await followToClient(start));
}

async function followToClient(start: URL): Promise<URL> {
  let current = start;
  for (let hop = 0; hop < 10; hop++) {
    let response = await browserFetch(current, { redirect: 'manual' });
    if (response.status === 200) response = await approve(current, await response.text());
    const location = response.headers.get('location');
    if (!location) throw new Error(`${current.pathname} answered ${response.status}: ${await response.text()}`);
    current = new URL(location, current);
    if (current.href.startsWith(REDIRECT_URI)) return current;
  }
  throw new Error('the sign-in did not come back to the client');
}

/** Send the approval page's form, as its button does. */
function approve(page: URL, html: string): Promise<Response> {
  const field = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? '';
  const action = /<form method="POST" action="([^"]*)"/.exec(html)?.[1];
  if (!action) throw new Error(`${page.pathname} is not an approval page: ${html.slice(0, 300)}`);
  return browserFetch(new URL(action, page), {
    method: 'POST',
    redirect: 'manual',
    body: new URLSearchParams({ csrf: field('csrf'), consent_session: field('consent_session') }),
  });
}

/**
 * Sign in on the server's own login page, in a browser of its own, for an authorization request some client made. The
 * answer is the client's address that the browser is sent back to.
 */
export async function signInOnLoginPage(start: URL, username: string): Promise<URL> {
  clearBrowserCookies();
  const html = await (await browserFetch(start)).text();
  const pendingAuthId = /name="pending_auth_id"\s+value="([^"]+)"/.exec(html)?.[1];
  if (!pendingAuthId) throw new Error(`not a login page: ${html.slice(0, 300)}`);
  const callback = new URL('/oauth/callback', start);
  callback.search = new URLSearchParams({ pending_auth_id: pendingAuthId, username }).toString();
  const answer = await browserFetch(callback, { redirect: 'manual' });
  const back = answer.headers.get('location');
  if (!back) throw new Error(`the login page answered ${answer.status}: ${(await answer.text()).slice(0, 300)}`);
  return new URL(back, callback);
}
