import { type AuthInfo } from '@frontmcp/protocol';
import {
  createRequestStore,
  parseAuthorizationCredentials,
  parseBearerToken,
  redactSecretsInTurns,
  redactSentCredentials,
  sentCredentialTexts,
  type ObjectRequestStore,
} from '@frontmcp/utils';

import { retryAfterMsOf } from '../transport/mcp-20260728/client/mcp-stateless.client';
import { remoteHttpFailureOf, type RemoteHttpFailure } from './resilience/retry';

export interface RemoteRequestScope {
  headers: Record<string, string>;
  /** The calling user's auth info, for a token source that keeps tokens per caller. */
  authInfo?: Partial<AuthInfo>;
  /** The credentials the requests of the call carried. */
  sent: Set<string>;
  refusal?: RemoteHttpFailure;
}

/**
 * The access tokens of a remote: sends a request with a token, which it adds to `sent`, and handles the remote refusing
 * it (HTTP 401).
 */
export interface RemoteTokenSource {
  send(
    input: string | URL | Request,
    init: RequestInit | undefined,
    extra: Record<string, string>,
    authInfo?: Partial<AuthInfo>,
    sent?: Set<string>,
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
 * 2026-07-28 client's failures do), which a retry waits for. A failure, thrown or an error result, has `[REDACTED]` where
 * it repeats a credential the requests carried.
 */
export async function withRemoteRequestHeaders<T>(
  requestScopes: RemoteRequestScopes,
  headers: Record<string, string>,
  operation: () => Promise<T>,
  authInfo?: Partial<AuthInfo>,
): Promise<T> {
  const sent = new Set<string>();
  const scope: RemoteRequestScope = { headers, authInfo, sent };
  try {
    const result = await requestScopes.run(scope, operation);
    const isError = (result as { isError?: unknown } | undefined)?.isError === true;
    return isError ? ((await redactSecretsInTurns(result, [...sent])) as T) : result;
  } catch (error) {
    await redactError(error, [...sent]);
    throw withRefusal(error, scope.refusal);
  }
}

/** {@link withRemoteRequestHeaders} for an answer that is passed on, which has `[REDACTED]` for those credentials too. */
export async function withRemoteAnswer<T>(
  requestScopes: RemoteRequestScopes,
  headers: Record<string, string>,
  operation: () => Promise<T>,
  authInfo?: Partial<AuthInfo>,
): Promise<T> {
  let sent: Iterable<string> = [];
  const operationAndSent = async () => {
    sent = requestScopes.getStore()?.sent ?? [];
    return operation();
  };
  return redactSentCredentials(
    await withRemoteRequestHeaders(requestScopes, headers, operationAndSent, authInfo),
    sent,
  );
}

/** Redacts `secrets` in the message, the stack and the `data` (the remote's answer) of `error`, in place. */
async function redactError(error: unknown, secrets: string[]): Promise<void> {
  if (!(error instanceof Error)) return;
  if ('data' in error && error.data !== undefined) error.data = await redactSecretsInTurns(error.data, secrets);
  for (const field of ['message', 'stack'] as const) {
    const redacted = (await redactSecretsInTurns(error[field], secrets)) as string;
    // The message of a `DOMException` cannot be set
    if (redacted !== error[field]) error[field] = redacted;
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
 * @param connectionCredentials - The values of the connection's own headers that are credentials
 */
export function createRemoteRequestFetch(
  requestScopes: RemoteRequestScopes,
  connectionCarriesHeaders: boolean,
  tokens?: RemoteTokenSource,
  connectionCredentials: readonly string[] = [],
): typeof fetch {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const scope = requestScopes.getStore();
    const extra = scope?.headers ?? {};
    const carriesCredentials = connectionCarriesHeaders || tokens !== undefined || Object.keys(extra).length > 0;
    for (const value of connectionCredentials) addCredential(value, scope?.sent);
    let response: Response;
    if (tokens) response = await tokens.send(input, init, extra, scope?.authInfo, scope?.sent);
    else {
      response = await fetch(input, carriesCredentials ? withHeaders(init, extra, scope?.sent) : init);
    }
    if (scope && response.status >= 400) {
      scope.refusal = { status: response.status, retryAfterMs: retryAfterMsOf(response.headers.get('retry-after')) };
    }
    return response;
  };
}

/**
 * Adds the texts an answer can repeat the credential in a header value as. One with the scheme `Bearer`, `Basic` or `DPoP`
 * is added without it, so that the answer keeps the word.
 */
function addCredential(value: string, sent: Set<string> | undefined): void {
  const texts = sentCredentialTexts(value);
  const withoutScheme =
    parseBearerToken(value) ??
    parseAuthorizationCredentials(value, 'Basic') ??
    parseAuthorizationCredentials(value, 'DPoP');
  if (withoutScheme !== undefined) texts.shift();
  for (const text of texts) sent?.add(text);
}

/**
 * `init` with `extra` headers set, following no redirect unless it already refuses them. The credentials in `extra` are
 * added to `sent`.
 */
export function withHeaders(
  init: RequestInit | undefined,
  extra: Record<string, string>,
  sent?: Set<string>,
): RequestInit {
  const headers = new Headers(init?.headers);
  for (const [name, value] of Object.entries(extra)) {
    headers.set(name, value);
    addCredential(value, sent);
  }
  const redirect = init?.redirect === 'error' ? 'error' : 'manual';
  return { ...init, headers, redirect };
}
