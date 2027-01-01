/**
 * Where an `authProviders` credential may go: the `origins` its provider lists, and nowhere for a provider without them.
 * Loaded on the first `this.fetch()` with `credentials: { provider }`.
 */
import type { LookupAddress } from 'node:dns';

import { base64urlEncode, classifyIpAddress, comparableHostname, isEdgeRuntime, pinnedFetch } from '@frontmcp/utils';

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
 * (`https://api.example.com`) or names every subdomain of a host (`https://*.example.com`). `localhost`, or an address
 * that is not public for `classifyIpAddress`, is allowed only when an entry names its exact origin.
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

/** Whether `hostname` names this machine, or is an IP address that is not public. */
function isLocalHost(hostname: string): boolean {
  const host = comparableHostname(hostname);
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const address = classifyIpAddress(host);
  return address !== undefined && address.range !== 'public';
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
 * resolved, and refused when it resolves to an address that is not public for `classifyIpAddress` (allowed only when an
 * entry names its exact origin), or to one the caller's `rules` refuse. Answers the fetch that connects only to the
 * addresses checked, when the runtime has one.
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
  if (addresses.some(({ address }) => classifyIpAddress(address)?.range !== 'public')) {
    throw new CredentialOriginNotAllowedError(
      providerName,
      target.origin,
      'its host resolves to a loopback, private or link-local address, or another that is not public; ' +
        'list the exact origin to allow it',
    );
  }
  rules.checkAddresses?.(target.hostname.replace(/^\[|\]$/g, ''), addresses);
  return sendTo(addresses, providerName);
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
 * A fetch that connects only to `addresses`, for every request `fetch` takes: it reads the request as `fetch` does, and
 * refuses what `fetch` refuses, an answer that has not the `integrity` of its request among them. A redirect is not
 * followed. A request with a `dispatcher` of its own, which would connect where that says, is refused, and so is a
 * `Request` with a body of more than {@link MAX_REQUEST_BODY}. Runtimes where fetch goes through a dispatcher of its own
 * (a proxy) send after the check alone.
 */
function sendTo(addresses: readonly LookupAddress[], providerName: string): CredentialSend | undefined {
  if (isEdgeRuntime() || fetchHasOwnDispatcher()) return undefined;
  const pinned = pinnedFetch(addresses);
  return async (input, init) => {
    if ((init as { dispatcher?: unknown }).dispatcher) {
      throw new CredentialOriginNotAllowedError(
        providerName,
        originOrUrl(input instanceof Request ? input.url : String(input)),
        'a wildcard entry of its origins allows it, and such a request connects to the addresses that were checked, not ' +
          'through a dispatcher of its own; list the exact origin to use one',
      );
    }
    const request = new Request(input, init);
    const { url, method, headers, redirect, integrity } = request;
    // The signals that were given, as `request.signal` follows them only while `request` is kept; null takes that of a
    // Request away
    const ofInput = input instanceof Request ? input.signal : undefined;
    const signal = (init.signal === undefined ? ofInput : init.signal) ?? undefined;
    signal?.throwIfAborted();
    const body = await bodyOf(request, init.body, signal);
    const response = await pinned(url, { method, headers, signal, ...(body && { body }) });
    if (redirect === 'error' && REDIRECT_STATUSES.has(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      throw new TypeError(`fetch failed: ${new URL(url).origin} redirected`);
    }
    return withUrl(integrity ? await checked(response, integrity) : response, url);
  };
}

/** The statuses that `fetch` reads as a redirect; 304 is an answer to a conditional request. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** An item of an `integrity` value: the algorithm, and the digest before any option. */
const INTEGRITY_ITEM = /^sha(256|384|512)(?:-([^?]*))?/i;

/**
 * `response` once its decoded bytes have one of the digests that `integrity` gives for its strongest algorithm, as
 * `fetch` checks it; an item of another algorithm does not count. The body is read whole before that.
 *
 * @throws TypeError when they have none of them, or there is no body to check
 */
async function checked(response: Response, integrity: string): Promise<Response> {
  const { status, statusText, headers } = response;
  if (!response.body) throw new TypeError('fetch failed: the answer has no body to check against integrity');
  const bytes = await response.arrayBuffer();
  const items = integrity.split(/\s+/).flatMap((item) => {
    const [, size, digest = ''] = INTEGRITY_ITEM.exec(item) ?? [];
    return size ? [{ size: Number(size), digest }] : [];
  });
  if (items.length > 0) {
    const strongest = Math.max(...items.map(({ size }) => size));
    const actual = base64urlEncode(new Uint8Array(await crypto.subtle.digest(`SHA-${strongest}`, bytes)));
    if (!items.some(({ size, digest }) => size === strongest && asBase64url(digest) === actual)) {
      throw new TypeError('fetch failed: integrity mismatch');
    }
  }
  return new Response(bytes, { status, statusText, headers });
}

function asBase64url(digest: string): string {
  return digest.replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/** The most bytes of a `Request` that are read before it is sent, which is 10 MiB. A stream in `init.body` has no limit. */
const MAX_REQUEST_BODY = 10 * 1024 * 1024;

/**
 * What `request` sends: the stream it was given as its body, or else the bytes, whose length the host is told.
 *
 * @throws TypeError when the body of a `Request` is longer than {@link MAX_REQUEST_BODY}
 */
async function bodyOf(
  request: Request,
  given: BodyInit | null | undefined,
  signal: AbortSignal | undefined,
): Promise<ReadableStream<Uint8Array> | Uint8Array<ArrayBuffer> | undefined> {
  if (!request.body) return undefined;
  if (typeof given === 'object' && given !== null && Symbol.asyncIterator in given) return request.body;
  const reader = request.body.getReader();
  // The body of a Request can be a stream that never ends: it is read until the request ends
  const stop = () => void reader.cancel(signal?.reason).catch(() => undefined);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const parts: Uint8Array<ArrayBuffer>[] = [];
    // What `init.body` holds is in memory already
    let left = given === undefined || given === null ? MAX_REQUEST_BODY : Infinity;
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      left -= next.value.byteLength;
      if (left < 0) {
        await reader.cancel().catch(() => undefined);
        throw new TypeError(
          `fetch(): the body of the Request has more than ${MAX_REQUEST_BODY} bytes, the most for a host that a wildcard ` +
            'entry of the provider allows; give a longer body as a stream in init.body',
        );
      }
      parts.push(next.value);
    }
    signal?.throwIfAborted();
    return new Uint8Array(await new Blob(parts).arrayBuffer());
  } finally {
    signal?.removeEventListener('abort', stop);
  }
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
