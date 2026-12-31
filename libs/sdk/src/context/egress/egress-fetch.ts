import type { LookupAddress } from 'node:dns';

import { fetchHasOwnDispatcher } from '@frontmcp/auth';
import { getRuntimeContext, isEdgeRuntime, isNode } from '@frontmcp/utils';

import type { FetchEgressOptionsInterface } from '../../common/types/options/outbound-fetch';
import { EgressDeniedError } from '../../errors';
import { EgressPolicy } from './egress-policy';

/** A `fetch` that `this.fetch()` sends a request with. */
export type EgressSend = (input: RequestInfo | URL, init: RequestInit) => Promise<Response>;

type ConnectCallback = (error: Error | null, socket: unknown) => void;
type Connector = (options: { hostname: string }, callback: ConnectCallback) => void;
type LookupCallback = (error: Error | null, address: string | LookupAddress[], family?: number) => void;

interface UndiciParts {
  Agent: new (options: { connect: Connector }) => object;
  Dispatcher1Wrapper: new (dispatcher: object) => object;
  buildConnector(options: {
    allowH2: false;
    lookup?: (hostname: string, options: { all?: boolean }, callback: LookupCallback) => void;
  }): Connector;
}

const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BODY_HEADERS = ['content-type', 'content-length', 'content-encoding', 'content-language', 'content-location'];
const ORIGIN_BOUND_HEADERS = ['authorization', 'cookie', 'proxy-authorization'];

const sendsByOptions = new WeakMap<FetchEgressOptionsInterface, EgressSend>();
const policiesByOptions = new WeakMap<FetchEgressOptionsInterface, EgressPolicy>();
let defaultSend: EgressSend | undefined;
let defaultPolicy: EgressPolicy | undefined;

/** The send of a server's `fetch.egress`, built once per options object; the defaults without one. */
export function egressSendFor(options: FetchEgressOptionsInterface | undefined): EgressSend {
  if (!options) return (defaultSend ??= createEgressSend(policyFor(undefined)));
  let send = sendsByOptions.get(options);
  if (!send) {
    send = createEgressSend(policyFor(options));
    sendsByOptions.set(options, send);
  }
  return send;
}

function policyFor(options: FetchEgressOptionsInterface | undefined): EgressPolicy {
  if (!options) return (defaultPolicy ??= new EgressPolicy());
  let policy = policiesByOptions.get(options);
  if (!policy) {
    policy = new EgressPolicy(options);
    policiesByOptions.set(options, policy);
  }
  return policy;
}

/** `send`, for a destination another check pinned already, refused first when `fetch.egress` refuses its host. */
export function egressCheckedSend(options: FetchEgressOptionsInterface | undefined, send: EgressSend): EgressSend {
  const policy = policyFor(options);
  return (input, init) => {
    const url = URL.parse(requestUrlOf(input));
    if (url) assertHostAllowed(policy, url);
    return send(input, init);
  };
}

/**
 * A check, for a request to `url` that another check pinned to the DNS answer it judged, that throws EgressDeniedError
 * when `fetch.egress` refuses one of those addresses.
 */
export function egressAddressCheck(
  options: FetchEgressOptionsInterface | undefined,
  url: string,
): (hostname: string, addresses: ReadonlyArray<{ address: string }>) => void {
  const policy = policyFor(options);
  return (hostname, addresses) => {
    const refusal = policy.addressesRefusal(hostname, addresses);
    if (refusal) throw new EgressDeniedError(URL.parse(url)?.origin ?? hostname, refusal);
  };
}

function createEgressSend(policy: EgressPolicy): EgressSend {
  let pinningAgent: object | null | undefined;
  return async (input, init) => {
    const url = URL.parse(requestUrlOf(input));
    // Only a page has a base for a relative URL; everywhere else fetch refuses one
    if (!url) return fetch(input, init);
    assertHostAllowed(policy, url);
    const agent = 'dispatcher' in init ? null : (pinningAgent ??= nodePinningAgent(policy));
    if (!agent) return fetchCheckingEachHop(policy, input, init);
    return withEgressRefusal(fetch(input, { ...init, dispatcher: agent } as RequestInit));
  };
}

/**
 * An undici agent that checks every connection it opens, on each redirect hop: the host, then each address its DNS
 * answer holds, connecting to the addresses it checked. Null on a runtime without one: an edge or a browser, a server
 * whose `fetch` goes through a dispatcher of its own (a proxy), or a build without undici.
 */
function nodePinningAgent(policy: EgressPolicy): object | null {
  if (!isNode() || isEdgeRuntime() || fetchHasOwnDispatcher()) return null;
  const undici = loadUndici();
  if (!undici) return null;
  const dns: typeof import('node:dns') = require('node:dns');
  // HTTP/1.1, as for Node's fetch: a connector of its own would otherwise offer HTTP/2 (undici 8)
  const connect = undici.buildConnector({ allowH2: false });
  const connectTo = (addresses: LookupAddress[]) =>
    undici.buildConnector({
      allowH2: false,
      // Answers later, as `dns.lookup` does
      lookup: (_hostname, options, callback) => {
        if (options.all) process.nextTick(callback, null, addresses);
        else process.nextTick(callback, null, addresses[0].address, addresses[0].family);
      },
    });
  // Node's fetch dispatches with the handlers undici 8's Agent takes only through Dispatcher1Wrapper
  const agent = new undici.Agent({
    connect: (options, callback) => {
      const verdict = policy.hostVerdict(options.hostname);
      if (verdict.kind === 'refused') return callback(refused(options.hostname, verdict.reason), null);
      if (verdict.kind === 'allowed') return connect(options, callback);
      dns.lookup(options.hostname, { all: true }, (error, addresses) => {
        if (error) return callback(error, null);
        const refusal = policy.addressesRefusal(options.hostname, addresses);
        if (refusal) return callback(refused(options.hostname, refusal), null);
        connectTo(addresses)(options, callback);
      });
    },
  });
  return new undici.Dispatcher1Wrapper(agent);
}

/** undici's agent and connector, without its entry point, which installs a global dispatcher when loaded. */
function loadUndici(): UndiciParts | undefined {
  const agentModule = 'undici/lib/dispatcher/agent.js';
  const wrapperModule = 'undici/lib/dispatcher/dispatcher1-wrapper.js';
  const connectorModule = 'undici/lib/core/connect.js';
  try {
    return {
      Agent: require(agentModule),
      Dispatcher1Wrapper: require(wrapperModule),
      buildConnector: require(connectorModule),
    };
  } catch {
    return undefined;
  }
}

/** What Node's fetch says of a redirect to a URL that is not http or https. */
const REDIRECTED_TO_OTHER_SCHEME = 'URL scheme must be a HTTP(S) scheme';
const HTTP_ONLY = 'it requests http and https URLs only';

const connectionRefusals = new Map<string, EgressDeniedError>();

function refused(hostname: string, reason: string): EgressDeniedError {
  const refusal = new EgressDeniedError(hostname, reason);
  connectionRefusals.set(String(refusal), refusal);
  if (connectionRefusals.size > 64) connectionRefusals.delete(connectionRefusals.keys().next().value as string);
  return refusal;
}

async function withEgressRefusal(response: Promise<Response>): Promise<Response> {
  try {
    return await response;
  } catch (error) {
    const cause = (error as { cause?: { message?: unknown } }).cause;
    if (cause instanceof EgressDeniedError) throw cause;
    if (cause?.message === REDIRECTED_TO_OTHER_SCHEME) {
      throw new EgressDeniedError('a redirect to a URL of another scheme', HTTP_ONLY);
    }
    // fetch rewraps an error from another realm (a test sandbox) as new Error(String(error))
    const rewrapped = typeof cause?.message === 'string' ? connectionRefusals.get(cause.message) : undefined;
    throw rewrapped ?? error;
  }
}

/**
 * Where no agent can pin connections, each hop is checked before it is sent: its host, and on Node the addresses a
 * lookup returns (the connection resolves again). A browser follows redirects itself, so only the first hop is checked.
 * A body is sent as it streams; a copy kept for a redirect that sends it again is read only when one does.
 */
async function fetchCheckingEachHop(
  policy: EgressPolicy,
  input: RequestInfo | URL,
  init: RequestInit,
): Promise<Response> {
  const requestedRedirect = init.redirect ?? (input instanceof Request ? input.redirect : 'follow');
  const dispatcherInit = 'dispatcher' in init ? ({ dispatcher: init.dispatcher } as RequestInit) : undefined;
  if (requestedRedirect !== 'follow' || getRuntimeContext().runtime === 'browser') {
    await assertDestinationAllowed(policy, new URL(requestUrlOf(input)));
    return fetch(input, init);
  }
  let request = new Request(input, { ...init, redirect: 'manual' });
  let replay: Request | ArrayBuffer | undefined = request.body && !isStream(init.body) ? request.clone() : undefined;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertDestinationAllowed(policy, new URL(request.url));
    const response = await fetch(request, dispatcherInit);
    const location = response.headers.get('location');
    if (!REDIRECT_STATUSES.has(response.status) || location === null) {
      if (replay instanceof Request) await replay.body?.cancel();
      return response;
    }
    await response.body?.cancel();
    ({ request, replay } = await redirectedRequest(request, response.status, new URL(location, request.url), replay));
  }
  throw new TypeError(`fetch failed: more than ${MAX_REDIRECTS} redirects`);
}

/** The next hop's request, as fetch builds it: a body sent as a stream cannot be sent again, except to a 303. */
async function redirectedRequest(
  request: Request,
  status: number,
  location: URL,
  replay: Request | ArrayBuffer | undefined,
): Promise<{ request: Request; replay: ArrayBuffer | undefined }> {
  if (request.body && status !== 303 && !replay) {
    throw new TypeError('fetch failed: a request body sent as a stream cannot be sent again to follow a redirect');
  }
  const becomesGet =
    status === 303 ? request.method !== 'HEAD' : (status === 301 || status === 302) && request.method === 'POST';
  const keepsBody = request.body !== null && !becomesGet;
  if (!keepsBody && replay instanceof Request) await replay.body?.cancel();
  const body = keepsBody ? (replay instanceof Request ? await replay.arrayBuffer() : replay) : undefined;
  const headers = new Headers(request.headers);
  if (becomesGet) for (const name of BODY_HEADERS) headers.delete(name);
  if (location.origin !== new URL(request.url).origin) for (const name of ORIGIN_BOUND_HEADERS) headers.delete(name);
  const next = new Request(location, {
    method: becomesGet ? 'GET' : request.method,
    headers,
    body,
    redirect: 'manual',
    signal: request.signal,
  });
  return { request: next, replay: body };
}

function isStream(body: BodyInit | null | undefined): boolean {
  return body instanceof ReadableStream || (typeof body === 'object' && body !== null && Symbol.asyncIterator in body);
}

/** Throws unless the URL is http or https, the only schemes `this.fetch()` requests, and names a host that is not refused. */
function assertHostAllowed(policy: EgressPolicy, url: URL): void {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new EgressDeniedError(`a ${url.protocol} URL`, HTTP_ONLY);
  }
  const verdict = policy.hostVerdict(url.hostname);
  if (verdict.kind === 'refused') throw new EgressDeniedError(url.origin, verdict.reason);
}

const UNPINNED =
  'fetch.egress.strict refuses a connection it cannot pin to the checked addresses (a proxy dispatcher, a ' +
  "request's own dispatcher, or a runtime without DNS); name the host in fetch.egress.allow";

async function assertDestinationAllowed(policy: EgressPolicy, url: URL): Promise<void> {
  assertHostAllowed(policy, url);
  if (policy.hostVerdict(url.hostname).kind === 'allowed') return;
  if (policy.strict) throw new EgressDeniedError(url.origin, UNPINNED);
  const addresses = await resolvedAddresses(url.hostname);
  const refusal = addresses && policy.addressesRefusal(url.hostname, addresses);
  if (refusal) throw new EgressDeniedError(url.origin, refusal);
}

/** The host's addresses on Node; undefined where the runtime resolves names itself, or the lookup fails. */
async function resolvedAddresses(hostname: string): Promise<LookupAddress[] | undefined> {
  if (!isNode() || isEdgeRuntime()) return undefined;
  const dns: typeof import('node:dns') = require('node:dns');
  return dns.promises.lookup(hostname, { all: true }).catch(() => undefined);
}

/** The URL `fetch` requests for a value: a Request's (of any `fetch` implementation), else the value as a string. */
export function requestUrlOf(input: RequestInfo | URL): string {
  const isRequest = input instanceof Request || Object.prototype.toString.call(input) === '[object Request]';
  return isRequest ? (input as Request).url : String(input);
}
