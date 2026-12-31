import type { LookupAddress } from 'node:dns';

import type { JSONWebKeySet } from 'jose';

import { isRedirectResponse, readTextWithLimit, ResponseTooLargeError, type PinnedFetch } from '@frontmcp/utils';

import { fetchHasOwnDispatcher, fetchPinnedTo, resolveAndCheckHostname } from '../../cimd/cimd.validator';
import { isWagLoopbackHost, wagKeyUrlProblem, wagLoopbackAllowed, type WagEntryContext } from './wag.config';
import { WAG_FETCH_MAX_BYTES, WAG_FETCH_TIMEOUT_MS, WAG_MAX_KEYS } from './wag.constants';

const ACCEPTED_MEDIA_TYPES = ['application/json', 'application/jwk-set+json'];

/**
 * A discovery or key fetch that failed; the grant it served is refused with `key_fetch_failed`.
 * @experimental
 */
export class WagFetchError extends Error {
  /** The HTTP status of an answer that came and cannot be used; undefined when none came. */
  readonly status?: number;
  /** The wait in seconds that its `Retry-After` asked for. */
  readonly retryAfterSeconds?: number;

  constructor(
    readonly url: string,
    detail: string,
    { status, retryAfterSeconds, ...options }: { cause?: unknown; status?: number; retryAfterSeconds?: number } = {},
  ) {
    super(`Fetching ${url} failed: ${detail}`, options);
    this.name = 'WagFetchError';
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** The wait a `Retry-After` header names, in seconds or as a date, which HTTP writes in GMT. */
function retryAfterSecondsOf(header = ''): number | undefined {
  if (/^\d{1,9}$/.test(header)) return Number(header);
  const until = header.endsWith('GMT') ? Date.parse(header) : NaN;
  return Number.isNaN(until) ? undefined : Math.max(Math.ceil((until - Date.now()) / 1000), 0);
}

/**
 * The outcome of the private-address check on a hostname.
 * @experimental
 */
export interface WagHostCheck {
  allowed: boolean;
  reason: string;
  /** The checked addresses: the only ones the fetch connects to. */
  addresses?: LookupAddress[];
}

/**
 * The network pieces the WAG fetcher uses; replaced in tests only.
 * @experimental
 */
export interface WagFetchDeps {
  /** Resolves a hostname and refuses private, loopback, link-local and shared addresses in every form. */
  resolveHost?: (hostname: string) => Promise<WagHostCheck>;
  /** The `fetch` that connects only to the checked addresses. */
  fetchFor?: (addresses: readonly LookupAddress[] | undefined) => PinnedFetch;
  timeoutMs?: number;
}

/**
 * The entry settings a fetch obeys.
 * @experimental
 */
export interface WagFetchScope extends WagEntryContext {
  allowLoopback?: boolean;
}

/**
 * Fetch a JSON document for a WAG entry through the pinned, address-checked fetcher, with no redirect, 5 s (the host
 * lookup included) and 64 KiB. Refused where the connection cannot be pinned to the checked addresses.
 * @experimental
 * @throws WagFetchError on any failure
 */
export async function fetchWagJson(url: string, scope: WagFetchScope = {}, deps: WagFetchDeps = {}): Promise<unknown> {
  const urlProblem = wagKeyUrlProblem(url, scope.allowLoopback, scope);
  if (urlProblem) throw new WagFetchError(url, `the URL ${urlProblem}`);
  const { hostname } = new URL(url);
  const isAllowedLoopback = wagLoopbackAllowed(scope.allowLoopback, scope) && isWagLoopbackHost(hostname);

  const controller = new AbortController();
  const timeoutMs = deps.timeoutMs ?? WAG_FETCH_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let status: number | undefined;
  try {
    let addresses: LookupAddress[] | undefined;
    if (!isAllowedLoopback) {
      const resolving = (deps.resolveHost ?? resolveAndCheckHostname)(hostname);
      const check = await beforeAbort(resolving, controller.signal);
      if (!check.allowed) throw new WagFetchError(url, `the host is refused: ${check.reason}`);
      addresses = check.addresses;
    }
    const fetchChecked = deps.fetchFor ? deps.fetchFor(addresses) : fetchOnlyTo(url, addresses);
    const response = await fetchChecked(url, {
      method: 'GET',
      headers: { accept: ACCEPTED_MEDIA_TYPES.join(', ') },
      signal: controller.signal,
      redirect: 'manual',
    });
    if (isRedirectResponse(response)) {
      await response.body?.cancel().catch(() => undefined);
      throw new WagFetchError(url, `redirects are refused (HTTP ${response.status})`, { status: response.status });
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new WagFetchError(url, `HTTP ${response.status}`, {
        status: response.status,
        retryAfterSeconds: retryAfterSecondsOf(response.headers.get('retry-after')?.trim()),
      });
    }
    const mediaType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!ACCEPTED_MEDIA_TYPES.includes(mediaType)) {
      await response.body?.cancel().catch(() => undefined);
      throw new WagFetchError(url, `content-type '${mediaType}' is not JSON`, { status: response.status });
    }
    const text = await readTextWithLimit(response, WAG_FETCH_MAX_BYTES);
    status = response.status;
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof WagFetchError) throw error;
    // An answer that is too large is one, unlike a body that broke off
    if (error instanceof ResponseTooLargeError) status = 200;
    const detail = controller.signal.aborted ? `no response within ${timeoutMs} ms` : errorMessage(error);
    throw new WagFetchError(url, detail, { cause: error, status });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch a WAG entry's key set: a JWK Set of at most 20 keys.
 * @experimental
 * @throws WagFetchError on any failure
 */
export async function fetchWagKeySet(
  url: string,
  scope: WagFetchScope = {},
  deps: WagFetchDeps = {},
): Promise<JSONWebKeySet> {
  const document = await fetchWagJson(url, scope, deps);
  if (!isObject(document) || !Array.isArray(document['keys']))
    throw new WagFetchError(url, 'not a JWK Set', { status: 200 });
  const keys: unknown[] = document['keys'];
  if (keys.length > WAG_MAX_KEYS)
    throw new WagFetchError(url, `${keys.length} keys, at most ${WAG_MAX_KEYS}`, { status: 200 });
  if (!keys.every(isObject)) throw new WagFetchError(url, 'a key is not a JSON object', { status: 200 });
  return { keys } as JSONWebKeySet;
}

/**
 * The metadata URLs discovery tries, in order: OpenID Connect Discovery (appended), then RFC 8414 (inserted).
 * @experimental
 */
export function wagDiscoveryUrls(issuer: string): [string, string] {
  const { origin, pathname } = new URL(issuer);
  const issuerWithoutSlash = issuer.endsWith('/') ? issuer.slice(0, -1) : issuer;
  const pathWithoutSlash = pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  return [
    `${issuerWithoutSlash}/.well-known/openid-configuration`,
    `${origin}/.well-known/oauth-authorization-server${pathWithoutSlash}`,
  ];
}

/**
 * The `jwks_uri` of the first metadata document whose `issuer` is byte-identical to the entry's (WAG §6.1).
 * @experimental
 * @throws WagFetchError when neither document qualifies
 */
export async function discoverWagJwksUri(
  issuer: string,
  scope: WagFetchScope = {},
  deps: WagFetchDeps = {},
): Promise<string> {
  const failures: string[] = [];
  for (const url of wagDiscoveryUrls(issuer)) {
    try {
      const document = await fetchWagJson(url, scope, deps);
      if (!isObject(document) || document['issuer'] !== issuer) {
        failures.push(`${url}: its issuer is not '${issuer}'`);
        continue;
      }
      const jwksUri = document['jwks_uri'];
      if (typeof jwksUri !== 'string') {
        failures.push(`${url}: no jwks_uri`);
        continue;
      }
      const urlProblem = wagKeyUrlProblem(jwksUri, scope.allowLoopback, scope);
      if (urlProblem) throw new WagFetchError(url, `its jwks_uri ${urlProblem}`);
      return jwksUri;
    } catch (error) {
      if (!(error instanceof WagFetchError)) throw error;
      failures.push(error.message);
    }
  }
  throw new WagFetchError(issuer, `no metadata document names this issuer (${failures.join('; ')})`);
}

/** The `fetch` that connects only to `addresses`; refused where Node's `fetch` has a dispatcher that resolves again. */
function fetchOnlyTo(url: string, addresses: readonly LookupAddress[] | undefined): PinnedFetch {
  if (addresses?.length && fetchHasOwnDispatcher()) {
    throw new WagFetchError(
      url,
      'fetch goes through a dispatcher of its own (a proxy or a custom Agent), which may connect to an address the ' +
        'private-address check did not approve; give this entry a static jwks instead',
    );
  }
  return fetchPinnedTo(addresses);
}

/** Settle with `work`, or reject as soon as `signal` aborts; a later result of `work` is dropped. */
function beforeAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('aborted'));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
