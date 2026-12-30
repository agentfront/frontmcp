import type { LookupAddress } from 'node:dns';

import { fetchHasOwnDispatcher } from '@frontmcp/auth';
import { getRuntimeContext, isEdgeRuntime, isNode, pinnedFetch } from '@frontmcp/utils';

import type { FetchEgressOptionsInterface } from '../../common/types/options/outbound-fetch';
import { EgressDeniedError } from '../../errors';
import { EgressPolicy } from './egress-policy';

/** A `fetch` that `this.fetch()` sends a request with. */
export type EgressSend = (input: RequestInfo | URL, init: RequestInit) => Promise<Response>;

const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BODY_HEADERS = ['content-type', 'content-length', 'content-encoding', 'content-language', 'content-location'];
const ORIGIN_BOUND_HEADERS = ['authorization', 'cookie', 'proxy-authorization'];

const UNPINNED =
  'fetch.egress.strict refuses a connection it cannot pin to the checked addresses (a proxy dispatcher, a ' +
  "request's own dispatcher, or a runtime without DNS); name the host in fetch.egress.allow";

const policies = new WeakMap<FetchEgressOptionsInterface, EgressPolicy>();

function policyFor(options: FetchEgressOptionsInterface): EgressPolicy {
  let policy = policies.get(options);
  if (!policy) {
    policy = new EgressPolicy(options);
    policies.set(options, policy);
  }
  return policy;
}

/** One request of a call, as it is sent to one address: a redirect makes another one. */
interface Hop {
  url: URL;
  method: string;
  headers: Headers;
  body?: Uint8Array<ArrayBuffer>;
}

/**
 * Sends a request where `fetch.egress` allows it. Each hop is checked before it is sent: its host, then every address
 * that its name resolves to, and on Node.js the connection goes to those addresses. A body is read whole first, so a
 * redirect can send it again.
 *
 * @param pinnedSend - Sends the request in place of fetch, where another check pinned its connection already
 */
export async function fetchWithinEgress(
  options: FetchEgressOptionsInterface,
  input: RequestInfo | URL,
  init: RequestInit,
  pinnedSend?: EgressSend,
): Promise<Response> {
  const policy = policyFor(options);
  const isBrowser = getRuntimeContext().runtime === 'browser';
  if (pinnedSend || isBrowser) {
    // A browser follows redirects itself, and does not say where to
    const first = input instanceof Request ? input.url : String(input);
    const base = isBrowser ? globalThis.location?.href : undefined;
    await checkedAddresses(policy, new URL(first, base), pinnedSend !== undefined);
    return (pinnedSend ?? fetch)(input, init);
  }

  const request = new Request(input, init);
  const body = request.body ? new Uint8Array(await request.arrayBuffer()) : undefined;
  const dispatcher = (init as { dispatcher?: unknown }).dispatcher;
  let hop: Hop = { url: new URL(request.url), method: request.method, headers: new Headers(request.headers), body };
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const response = await sendHop(policy, hop, request.signal, dispatcher);
    const location = response.headers.get('location');
    const isRedirect = REDIRECT_STATUSES.has(response.status) && location !== null;
    if (!isRedirect || request.redirect === 'manual') return withAddress(response, hop.url, redirects > 0);
    await response.body?.cancel().catch(() => undefined);
    if (request.redirect === 'error') throw new TypeError(`fetch failed: ${hop.url.origin} redirects`);
    hop = redirected(hop, response.status, new URL(location, hop.url));
  }
  throw new TypeError(`fetch failed: more than ${MAX_REDIRECTS} redirects`);
}

async function sendHop(policy: EgressPolicy, hop: Hop, signal: AbortSignal, dispatcher: unknown): Promise<Response> {
  const { url, method, headers, body } = hop;
  const canPin = dispatcher === undefined && isNode() && !isEdgeRuntime() && !fetchHasOwnDispatcher();
  const addresses = await checkedAddresses(policy, url, canPin);
  signal.throwIfAborted();
  const init = { method, headers, signal, body };
  if (addresses && canPin) return pinnedFetch(addresses)(url, init);
  const own = dispatcher === undefined ? {} : { dispatcher };
  return fetch(url, { ...init, ...own, redirect: 'manual' } as RequestInit);
}

/**
 * The addresses that the host of an allowed URL resolves to; undefined for one that is allowed as it is, and where the
 * runtime resolves names itself.
 *
 * @throws EgressDeniedError for a URL that `fetch.egress` refuses
 */
async function checkedAddresses(policy: EgressPolicy, url: URL, canPin: boolean): Promise<LookupAddress[] | undefined> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new EgressDeniedError(`a ${url.protocol} URL`, 'it requests http and https URLs only');
  }
  const verdict = policy.hostVerdict(url.hostname);
  if (verdict.kind === 'refused') throw new EgressDeniedError(url.origin, verdict.reason);
  if (verdict.kind === 'allowed') return undefined;
  if (policy.strict && !canPin) throw new EgressDeniedError(url.origin, UNPINNED);
  if (!isNode() || isEdgeRuntime()) return undefined;
  const dns: typeof import('node:dns') = require('node:dns');
  const addresses = await dns.promises.lookup(url.hostname, { all: true }).catch((error: unknown) => {
    // Behind a proxy the name can be one that only the proxy knows
    if (canPin) throw new TypeError('fetch failed', { cause: error });
    return undefined;
  });
  const refusal = addresses && policy.addressesRefusal(url.hostname, addresses);
  if (refusal) throw new EgressDeniedError(url.origin, refusal);
  return addresses;
}

/** The next request, as fetch makes it. */
function redirected({ url, method, headers, body }: Hop, status: number, location: URL): Hop {
  const becomesGet = status === 303 ? method !== 'HEAD' : (status === 301 || status === 302) && method === 'POST';
  const next = new Headers(headers);
  if (becomesGet) for (const name of BODY_HEADERS) next.delete(name);
  if (location.origin !== url.origin) for (const name of ORIGIN_BOUND_HEADERS) next.delete(name);
  return { url: location, method: becomesGet ? 'GET' : method, headers: next, body: becomesGet ? undefined : body };
}

function withAddress(response: Response, { href }: URL, isRedirected: boolean): Response {
  return Object.defineProperties(response, {
    url: { value: href, configurable: true },
    redirected: { value: isRedirected, configurable: true },
  });
}
