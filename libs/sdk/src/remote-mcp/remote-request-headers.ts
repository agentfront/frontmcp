import { type AuthInfo } from '@frontmcp/protocol';
import { createRequestStore, type ObjectRequestStore } from '@frontmcp/utils';

import { retryAfterMsOf } from '../transport/mcp-20260728/client/mcp-stateless.client';
import { remoteHttpFailureOf, type RemoteHttpFailure } from './resilience/retry';

export interface RemoteRequestScope {
  headers: Record<string, string>;
  /** The calling user's auth info, for a token source that keeps tokens per caller. */
  authInfo?: Partial<AuthInfo>;
  refusal?: RemoteHttpFailure;
}

/** The access tokens of a remote: sends a request with a token, and handles the remote refusing it (HTTP 401). */
export interface RemoteTokenSource {
  send(
    input: string | URL | Request,
    init: RequestInit | undefined,
    extra: Record<string, string>,
    authInfo?: Partial<AuthInfo>,
  ): Promise<Response>;
}

/**
 * The headers of the calls running on one remote connection, which owns it: its transport's requests read only these,
 * so a call's headers reach only the remote it was made to. Without `AsyncContext` a storage answers with the newest
 * open call of the request, and calls on two connections then never share one.
 * The connection unregisters it when it closes.
 */
export type RemoteRequestScopes = ObjectRequestStore<RemoteRequestScope>;

export function createRemoteRequestScopes(): RemoteRequestScopes {
  return createRequestStore<RemoteRequestScope>({ perObject: true });
}

/**
 * Runs `operation` so that every request the connection owning `requestScopes` sends while it runs carries `headers`.
 * When it fails after the remote refused a request, the failure carries that response's `Retry-After` (as the
 * 2026-07-28 client's failures do), which a retry waits for.
 */
export async function withRemoteRequestHeaders<T>(
  requestScopes: RemoteRequestScopes,
  headers: Record<string, string>,
  operation: () => Promise<T>,
  authInfo?: Partial<AuthInfo>,
): Promise<T> {
  const scope: RemoteRequestScope = { headers, authInfo };
  try {
    return await requestScopes.run(scope, operation);
  } catch (error) {
    throw withRefusal(error, scope.refusal);
  }
}

/** `error`, with the `Retry-After` of the refused response that caused it when its own failure has none. */
function withRefusal(error: unknown, refusal: RemoteHttpFailure | undefined): unknown {
  const failure = remoteHttpFailureOf(error);
  if (refusal?.retryAfterMs === undefined || failure?.status !== refusal.status || failure.retryAfterMs !== undefined) {
    return error;
  }
  return Object.assign(error as object, { http: refusal });
}

/**
 * The `fetch` a connection's transport sends through: it adds the headers of the {@link withRemoteRequestHeaders}
 * running on that connection. While a request carries credentials (the connection's own headers, or a caller's), a
 * redirect is not followed, so they cannot reach an origin the remote sent it to.
 *
 * @param requestScopes - The connection's scopes, whose calls' headers the requests carry
 * @param connectionCarriesHeaders - Whether the connection sends its own headers (`transportOptions.headers`, static `remoteAuth`)
 * @param tokens - The access token every request carries, which handles the remote refusing it
 */
export function createRemoteRequestFetch(
  requestScopes: RemoteRequestScopes,
  connectionCarriesHeaders: boolean,
  tokens?: RemoteTokenSource,
): typeof fetch {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const scope = requestScopes.getStore();
    const extra = scope?.headers ?? {};
    const carriesCredentials = connectionCarriesHeaders || tokens !== undefined || Object.keys(extra).length > 0;
    let response: Response;
    if (tokens) response = await tokens.send(input, init, extra, scope?.authInfo);
    else response = carriesCredentials ? await fetch(input, withHeaders(init, extra)) : await fetch(input, init);
    if (scope && response.status >= 400) {
      scope.refusal = { status: response.status, retryAfterMs: retryAfterMsOf(response.headers.get('retry-after')) };
    }
    return response;
  };
}

/** `init` with `extra` headers set, following no redirect unless it already refuses them. */
export function withHeaders(init: RequestInit | undefined, extra: Record<string, string>): RequestInit {
  const headers = new Headers(init?.headers);
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  const redirect = init?.redirect === 'error' ? 'error' : 'manual';
  return { ...init, headers, redirect };
}
