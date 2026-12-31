/**
 * Where an `authProviders` credential may go: the `origins` its provider lists, and nowhere for a provider without them.
 * Loaded on the first `this.fetch()` with `credentials: { provider }`.
 */
import type { LookupAddress } from 'node:dns';

import { isEdgeRuntime, pinnedFetch } from '@frontmcp/utils';

import { fetchHasOwnDispatcher } from '../cimd/cimd.validator';
import { AuthInternalError } from '../errors/auth-internal.error';
import type { CredentialDestinationRules, CredentialSend } from './fetch-credential-middleware';

/**
 * Thrown when `this.fetch()` would send a provider's credential to an origin its `origins` do not list, or for a
 * provider that lists no `origins`. Masked in production; the code stays.
 */
export class CredentialOriginNotAllowedError extends AuthInternalError {
  constructor(providerName: string, origin: string, reason?: string) {
    super(
      `fetch(): the credential of auth provider "${providerName}" is not sent to ${origin}: ` +
        (reason ?? `add it to the provider's origins to allow it`),
      'CREDENTIAL_ORIGIN_NOT_ALLOWED',
    );
  }
}

/** The refusal of `this.fetch()` with the credential of a provider that lists no `origins`: it goes nowhere. */
export function providerWithoutOriginsError(providerName: string, url: string): CredentialOriginNotAllowedError {
  return new CredentialOriginNotAllowedError(
    providerName,
    originOrUrl(url),
    'the provider lists no origins; set origins in its authProvidersVault entry to the origins its credential is for',
  );
}

/**
 * Whether a provider whose `origins` are given may send its credential to `url`. An entry is an exact origin
 * (`https://api.example.com`) or names every subdomain of a host (`https://*.example.com`). A loopback, private or
 * link-local address is allowed only when an entry names its exact origin.
 */
export function isCredentialOriginAllowed(url: string, origins: readonly string[]): boolean {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  if (origins.includes(target.origin)) return true;
  if (isLocalHost(target.hostname)) return false;
  return origins.some((origin) => {
    const match = /^([a-z][a-z0-9+.-]*:)\/\/\*\.(.+)$/i.exec(origin);
    return match !== null && target.protocol === match[1].toLowerCase() && target.host.endsWith(`.${match[2]}`);
  });
}

/** A loopback, private or link-local host: `localhost`, or an IPv4 or IPv6 address in those ranges. */
function isLocalHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '::') return true;
  if (host.startsWith('::ffff:') && !host.includes('.')) return true;
  if (/^(fc|fd|fe[89ab])[0-9a-f]*:/.test(host)) return true;
  const ipv4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (!ipv4) return false;
  const [first, second] = [Number(ipv4[1]), Number(ipv4[2])];
  return (
    first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 100 && second >= 64 && second <= 127)
  );
}

/** Refuse to send a provider's credential to `url` when its `origins` do not allow it. */
export function assertCredentialOrigin(providerName: string, url: string, origins: readonly string[]): void {
  if (!isCredentialOriginAllowed(url, origins))
    throw new CredentialOriginNotAllowedError(providerName, originOrUrl(url));
}

function originOrUrl(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return 'an invalid URL';
  }
}

/**
 * Check where a provider's credential goes, before it is attached. A host its `origins` allow through a wildcard entry is
 * resolved, and refused when it resolves to a loopback, private or link-local address (allowed only when an entry names
 * its exact origin), or to one the caller's `rules` refuse. Answers the fetch that connects only to the addresses
 * checked, when the runtime has one.
 */
export async function checkCredentialDestination(
  providerName: string,
  url: string,
  origins: readonly string[],
  rules: CredentialDestinationRules = {},
): Promise<CredentialSend | undefined> {
  assertCredentialOrigin(providerName, url, origins);
  const target = new URL(url);
  if (origins.includes(target.origin)) return undefined;
  const addresses = await resolve(target.hostname);
  if (addresses === undefined) return undefined;
  if (addresses === 'unresolved' || addresses.length === 0) {
    throw new CredentialOriginNotAllowedError(providerName, target.origin, 'its host could not be resolved');
  }
  if (addresses.some(({ address }) => isLocalHost(address))) {
    throw new CredentialOriginNotAllowedError(
      providerName,
      target.origin,
      'its host resolves to a loopback, private or link-local address; list the exact origin to allow it',
    );
  }
  rules.checkAddresses?.(target.hostname.replace(/^\[|\]$/g, ''), addresses);
  return sendTo(addresses, rules.fallback ?? fetch);
}

/** The host's addresses; undefined where the runtime cannot resolve names (a Worker, a browser). */
async function resolve(hostname: string): Promise<LookupAddress[] | 'unresolved' | undefined> {
  let dns: typeof import('node:dns');
  try {
    dns = require('node:dns') as typeof import('node:dns');
  } catch {
    return undefined;
  }
  try {
    return await dns.promises.lookup(hostname.replace(/^\[|\]$/g, ''), { all: true, verbatim: true });
  } catch {
    return 'unresolved';
  }
}

/**
 * A fetch that connects only to `addresses`, for a request with a string body or none. Other requests go through
 * `fallback`; runtimes where fetch goes through a dispatcher of its own (a proxy) send after the check alone.
 */
function sendTo(addresses: readonly LookupAddress[], fallback: CredentialSend): CredentialSend | undefined {
  if (isEdgeRuntime() || fetchHasOwnDispatcher()) return undefined;
  const pinned = pinnedFetch(addresses);
  return async (input, init) => {
    const { body, ...rest } = init;
    if (input instanceof Request || (body !== undefined && body !== null && typeof body !== 'string')) {
      return fallback(input, init);
    }
    const headers = new Headers(rest.headers);
    if (typeof body === 'string' && !headers.has('content-type'))
      headers.set('content-type', 'text/plain;charset=UTF-8');
    const response = await pinned(input, { ...rest, headers, ...(typeof body === 'string' && { body }) });
    if (init.redirect === 'error' && response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new TypeError(`fetch failed: ${String(input)} redirected`);
    }
    return withUrl(response, String(input));
  };
}

/** `response` answering `url`, as fetch's own: `url` and `redirected` set, and kept by `clone()`. */
function withUrl(response: Response, url: string): Response {
  const clone = response.clone.bind(response);
  return Object.defineProperties(response, {
    url: { value: url },
    redirected: { value: false },
    clone: { value: () => withUrl(clone(), url) },
  });
}
