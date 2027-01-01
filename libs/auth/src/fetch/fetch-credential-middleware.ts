/**
 * Fetch Credential Middleware
 *
 * Middleware that intercepts fetch init options to resolve and inject
 * upstream provider credentials. The auth provider decides HOW to apply
 * credentials — Bearer header, API key header, query parameter, basic auth, etc.
 *
 * Standard `RequestCredentials` strings ('include', 'same-origin', 'omit')
 * are passed through unchanged.
 */

import { AuthInvalidInputError } from '../errors/auth-internal.errors';
import { DEFAULT_CREDENTIAL_CONNECTION } from '../vault/credential-connection';

// ---------------------------------------------------------------------------
// Interfaces
// ---------------------------------------------------------------------------

/**
 * Resolves an access token for a named upstream provider.
 */
export interface TokenAccessor {
  getToken(providerId: string): Promise<string | null>;
}

/**
 * Describes how to apply a credential to an outgoing request.
 * Each auth provider type can implement its own strategy.
 */
/**
 * Result of applying credentials to a request.
 */
export interface CredentialApplyResult {
  /** Modified RequestInit (headers, etc.) */
  init: RequestInit;
  /** Modified URL (when credentials are injected as query params) */
  url?: string;
  /** The fetch to send the request with, when it must connect only to the addresses its destination was checked at. */
  send?: CredentialSend;
}

/** A fetch for a request whose destination was checked. */
export type CredentialSend = (input: RequestInfo | URL, init: RequestInit) => Promise<Response>;

/** The caller's own rules for where a provider's credential goes, on top of the provider's `origins`. */
export interface CredentialDestinationRules {
  /** Throws when the request must not connect to `addresses`, the DNS answer for `hostname` it would connect to. */
  checkAddresses?(hostname: string, addresses: ReadonlyArray<{ address: string; family: number }>): void;
}

export interface CredentialApplier {
  /**
   * Apply the credential to the request.
   *
   * @param token - The credential value (token, API key, etc.)
   * @param url - The target URL
   * @param init - The current RequestInit (headers, etc.)
   * @returns Modified init with credential applied, plus optional resolved URL
   */
  apply(token: string, url: string, init: RequestInit): CredentialApplyResult;
}

/**
 * Built-in applier: injects `Authorization: Bearer <token>` header.
 */
export const bearerApplier: CredentialApplier = {
  apply(token: string, _url: string, init: RequestInit): CredentialApplyResult {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    return { init: { ...init, headers } };
  },
};

/**
 * Built-in applier: injects a custom header with the token value.
 * Used for API keys (e.g., `X-API-Key: <token>`).
 */
export function headerApplier(headerName: string, prefix?: string): CredentialApplier {
  return {
    apply(token: string, _url: string, init: RequestInit): CredentialApplyResult {
      const headers = new Headers(init.headers);
      headers.set(headerName, prefix ? `${prefix} ${token}` : token);
      return { init: { ...init, headers } };
    },
  };
}

/**
 * Built-in applier: injects the token as a query parameter.
 */
export function queryApplier(paramName: string): CredentialApplier {
  return {
    apply(token: string, url: string, init: RequestInit): CredentialApplyResult {
      const urlObj = new URL(url);
      urlObj.searchParams.set(paramName, token);
      return { init, url: urlObj.toString() };
    },
  };
}

/**
 * Built-in applier: injects `Authorization: Basic <base64(user:pass)>` header.
 */
export const basicApplier: CredentialApplier = {
  apply(token: string, _url: string, init: RequestInit): CredentialApplyResult {
    const headers = new Headers(init.headers);
    // Token is expected to be "user:password" format
    const encoded = typeof btoa === 'function' ? btoa(token) : Buffer.from(token).toString('base64');
    headers.set('Authorization', `Basic ${encoded}`);
    return { init: { ...init, headers } };
  },
};

/**
 * Extended credentials that reference a named auth provider.
 */
export interface FrontMcpCredentials {
  /** Provider name to resolve token from vault */
  provider: string;
  /** The caller's named connection with the provider (`connections: true`); unset, the default one */
  connection?: string;
}

/**
 * Extended RequestInit that accepts either standard `RequestCredentials`
 * strings or a `FrontMcpCredentials` object with a provider reference.
 */
export type FrontMcpFetchInit = Omit<RequestInit, 'credentials'> & {
  credentials?: FrontMcpCredentials | RequestCredentials;
};

// ---------------------------------------------------------------------------
// Type Guard
// ---------------------------------------------------------------------------

export function isFrontMcpCredentials(creds: unknown): creds is FrontMcpCredentials {
  return (
    typeof creds === 'object' &&
    creds !== null &&
    'provider' in creds &&
    typeof (creds as { provider?: unknown }).provider === 'string' &&
    (creds as { provider: string }).provider.length > 0
  );
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

/** What applies `credentials: { provider }` to an outgoing request. */
export interface FetchCredentialApplier {
  applyCredentials(
    url: string,
    init: FrontMcpFetchInit,
    rules?: CredentialDestinationRules,
  ): Promise<CredentialApplyResult>;
}

/**
 * Applies the headers a provider's credential resolves to (what `this.authProviders.headers(provider, { connection })`
 * returns), so each provider decides how its credential is sent. A provider without a credential adds
 * none. The `credentials` object itself is never passed on to `fetch`.
 *
 * @param originsOf - The `origins` a provider lists: its credential goes to no other origin, and nowhere without them.
 */
export function providerHeadersCredentials(
  resolveHeaders: (providerName: string, connection?: string) => Promise<Record<string, string>>,
  originsOf: (providerName: string) => readonly string[] | undefined,
): FetchCredentialApplier {
  return {
    async applyCredentials(
      url: string,
      init: FrontMcpFetchInit,
      rules?: CredentialDestinationRules,
    ): Promise<CredentialApplyResult> {
      const { credentials, ...cleanInit } = init;
      if (!isFrontMcpCredentials(credentials)) {
        return { init: typeof credentials === 'string' ? (init as RequestInit) : cleanInit };
      }
      const { send } = await checkDestination(credentials.provider, url, originsOf, rules);
      const headers = new Headers(cleanInit.headers);
      for (const [name, value] of Object.entries(await resolveHeaders(credentials.provider, credentials.connection))) {
        headers.set(name, value);
      }
      return { init: { ...cleanInit, headers }, ...(send && { send }) };
    },
  };
}

/**
 * The check both appliers do before they resolve a credential: `url` must be of an origin the provider lists. Answers
 * the fetch that connects only to the addresses checked, when there is one.
 */
async function checkDestination(
  provider: string,
  url: string,
  originsOf: ((providerName: string) => readonly string[] | undefined) | undefined,
  rules?: CredentialDestinationRules,
): Promise<{ send?: CredentialSend }> {
  const credentialOrigins = await import('./credential-origins.js');
  const origins = originsOf?.(provider);
  if (!origins?.length) throw credentialOrigins.providerWithoutOriginsError(provider, url);
  return { send: await credentialOrigins.checkCredentialDestination(provider, url, origins, rules) };
}

/**
 * Middleware that resolves upstream provider tokens and delegates to
 * the provider's CredentialApplier to inject them into outgoing requests.
 *
 * By default, uses `bearerApplier` (Authorization: Bearer header).
 * Providers can register custom appliers for API keys, query params, basic auth, etc.
 * A token goes only to the `origins` its provider lists, as with {@link providerHeadersCredentials}, and nowhere without
 * them. It sends a provider's default connection only: a named `connection` is refused.
 *
 * @example
 * ```typescript
 * const origins: Record<string, string[]> = {
 *   github: ['https://api.github.com'],
 *   maps: ['https://maps.example.com'],
 * };
 * const middleware = new FetchCredentialMiddleware(
 *   tokenAccessor,
 *   { github: bearerApplier, maps: queryApplier('key') },
 *   (provider) => origins[provider],
 * );
 * ```
 */
export class FetchCredentialMiddleware implements FetchCredentialApplier {
  private readonly appliers: Map<string, CredentialApplier>;

  /**
   * @param tokenAccessor - Resolves a provider's token
   * @param appliers - How each provider's token is applied; `bearerApplier` for one that is not in it
   * @param originsOf - The `origins` a provider lists: `https://api.example.com`, or `https://*.example.com`
   */
  constructor(
    private readonly tokenAccessor: TokenAccessor,
    appliers: Record<string, CredentialApplier> | undefined,
    private readonly originsOf: (providerName: string) => readonly string[] | undefined,
  ) {
    this.appliers = new Map(Object.entries(appliers ?? {}));
  }

  /**
   * Inspect the `credentials` field. If it references a named provider,
   * check that its origins list the URL's, resolve the token and delegate to the provider's applier.
   */
  async applyCredentials(
    url: string,
    init: FrontMcpFetchInit,
    rules?: CredentialDestinationRules,
  ): Promise<CredentialApplyResult> {
    const creds = init.credentials;

    // No credentials or standard string → pass through
    if (!creds || typeof creds === 'string') {
      return { init: init as RequestInit };
    }

    if (!isFrontMcpCredentials(creds)) {
      // Strip non-standard credentials to prevent passing invalid object to native fetch
      const { credentials: _removed, ...rest } = init;
      return { init: rest };
    }

    if (creds.connection !== undefined && creds.connection !== DEFAULT_CREDENTIAL_CONNECTION) {
      throw new AuthInvalidInputError(
        `FetchCredentialMiddleware sends only the default connection of "${creds.provider}", not a named connection: ` +
          'use providerHeadersCredentials() (this.fetch in a tool) to send one',
      );
    }

    let { send } = await checkDestination(creds.provider, url, this.originsOf, rules);

    // Resolve token from vault
    const token = await this.tokenAccessor.getToken(creds.provider);
    if (!token) {
      const { credentials: _removed, ...rest } = init;
      return { init: rest };
    }

    // Get the provider's applier (default: Bearer header)
    const applier = this.appliers.get(creds.provider) ?? bearerApplier;

    // Remove custom credentials field before applying
    const { credentials: _removed, ...cleanInit } = init;

    // Let the provider decide how to inject the credential
    const applied = applier.apply(token, url, cleanInit);
    // An applier that writes a new URL (`queryApplier`) may name another origin, which is checked in its turn
    if (applied.url !== undefined && new URL(applied.url).origin !== new URL(url).origin) {
      ({ send } = await checkDestination(creds.provider, applied.url, this.originsOf, rules));
    }
    return { ...applied, ...(send && { send }) };
  }
}
