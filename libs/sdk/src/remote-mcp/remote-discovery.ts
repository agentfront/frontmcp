/**
 * What a token source reads before it sends a credential: the remote's protected resource metadata (RFC 9728) and the
 * metadata of an authorization server (RFC 8414) or OpenID provider. No request of it carries a credential, a header of
 * a caller or one of the connection.
 */
import { authChallengesOf } from '@frontmcp/auth';
import { fetchWithoutRedirect, readTextWithLimit } from '@frontmcp/utils';

import { RemoteAuthError } from '../errors/remote.errors';
import { DEFAULT_MAX_RESPONSE_BYTES } from '../transport/mcp-20260728/client/mcp-stateless.client';
import { fetchWithinOrigin } from '../utils/same-origin-fetch.utils';

/** How long an authorization server or a remote may take for an answer, to the end of it. */
export const ANSWER_TIMEOUT_MS = 30_000;
/** How long finding the token endpoint may take, over all addresses that are tried. */
export const METADATA_TIMEOUT_MS = 60_000;

/** The request that gets the remote's challenge: it changes nothing at a remote that answers it without a credential. */
const UNSIGNED_REQUEST = {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
};

type Metadata = Record<string, unknown>;

/**
 * The remote's protected resource metadata, the first there is: where its 401 answer to a request without a credential
 * says (`resource_metadata`, on the remote's own origin only), at the well-known address with its path, or at the one
 * of its origin.
 */
export async function readResourceMetadata(
  remote: URL,
  endsAt: number,
): Promise<{ metadataUrl: URL; metadata: Metadata } | undefined> {
  const challenged = await challengedMetadataUrl(remote, endsAt);
  const wellKnown = resourceMetadataUrls(remote).filter(({ href }) => href !== challenged?.href);
  for (const metadataUrl of challenged ? [challenged, ...wellKnown] : wellKnown) {
    const metadata = await firstJson([metadataUrl], endsAt);
    if (metadata) return { metadataUrl, metadata };
  }
  return undefined;
}

/**
 * {@link readResourceMetadata} for a grant made for somebody: its `resource` must be the identifier its address is of,
 * and at an address only the challenge names, the remote's URL or its origin.
 * @throws RemoteAuthError when the remote publishes none, or it names another resource
 */
export async function findResourceMetadata(
  appId: string,
  remote: URL,
  endsAt: number,
): Promise<{ resourceMetadata: Metadata; resource: string }> {
  const found = await readResourceMetadata(remote, endsAt);
  if (!found) {
    throw new RemoteAuthError(appId, 'the remote publishes no protected resource metadata, so no grant is sent');
  }
  const { metadataUrl, metadata } = found;
  const [ofPath, ofOrigin = ofPath] = resourceMetadataUrls(remote).map(({ href }) => href);
  const { resource } = metadata;
  let identifiers = [remote.href, remote.origin];
  if (metadataUrl.href === ofOrigin) identifiers = [remote.origin];
  else if (metadataUrl.href === ofPath) identifiers = [remote.href];
  if (typeof resource !== 'string' || !identifiers.some((identifier) => isSameUrl(resource, identifier))) {
    throw new RemoteAuthError(
      appId,
      `the protected resource metadata at ${metadataUrl.href} names no resource that is ${identifiers.join(' or ')}, so no grant is sent`,
    );
  }
  return { resourceMetadata: metadata, resource };
}

/**
 * The metadata of the authorization server or OpenID provider whose `issuer` is exactly `issuer`, a trailing slash
 * included. For an issuer with a path that is what it publishes for the path, never what its origin publishes.
 */
export function findIssuerMetadata(issuer: string, endsAt: number): Promise<Metadata | undefined> {
  const { origin, pathname } = new URL(issuer);
  const path = pathname.replace(/\/$/, '');
  const urls = [
    `/.well-known/oauth-authorization-server${path}`,
    `/.well-known/openid-configuration${path}`,
    ...(path ? [`${path}/.well-known/openid-configuration`] : []),
  ].map((address) => new URL(address, origin));
  return firstJson(urls, endsAt, (metadata) => metadata['issuer'] === issuer);
}

/** The address the remote's 401 challenge names for its metadata; undefined without one on the remote's origin. */
async function challengedMetadataUrl(remote: URL, endsAt: number): Promise<URL | undefined> {
  const response = await fetchWithoutRedirect(remote, { ...UNSIGNED_REQUEST, signal: timeLeft(endsAt) }).catch(
    () => undefined,
  );
  await response?.body?.cancel().catch(() => undefined);
  if (response?.status !== 401) return undefined;
  for (const { scheme, parameters } of authChallengesOf(response.headers.get('www-authenticate'))) {
    const address = parameters.get('resource_metadata');
    if ((scheme === 'bearer' || scheme === 'dpop') && address && isOnOrigin(address, remote.origin)) {
      return new URL(address);
    }
  }
  return undefined;
}

/** `/.well-known/oauth-protected-resource`: with the remote's path appended, then at its origin's root. */
function resourceMetadataUrls(remote: URL): URL[] {
  const path = remote.pathname.replace(/\/$/, '');
  const root = new URL('/.well-known/oauth-protected-resource', remote.origin);
  return path ? [new URL(`/.well-known/oauth-protected-resource${path}`, remote.origin), root] : [root];
}

/** True when `value` is a URL on `origin`. */
export function isOnOrigin(value: string, origin: string): boolean {
  try {
    return new URL(value).origin === origin;
  } catch {
    return false;
  }
}

/** True when `value` and `expected` are the same URL, but for a trailing slash and a fragment. Never for an issuer. */
export function isSameUrl(value: unknown, expected: string): boolean {
  if (typeof value !== 'string') return false;
  const spelling = (url: string) => {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}${parsed.search}`;
  };
  try {
    return spelling(value) === spelling(expected);
  } catch {
    return false;
  }
}

function timeLeft(endsAt: number): AbortSignal {
  return AbortSignal.timeout(Math.max(0, Math.min(ANSWER_TIMEOUT_MS, endsAt - Date.now())));
}

/** The JSON value of an answer; undefined when it is not JSON, or larger than 16 MiB. Throws at the time limit. */
export async function readJson(response: Response): Promise<unknown> {
  try {
    return JSON.parse(await readTextWithLimit(response, DEFAULT_MAX_RESPONSE_BYTES));
  } catch (error) {
    if ((error as Error).name === 'TimeoutError') throw error;
    return undefined;
  }
}

/** The JSON object of the first of `urls` that answers with one that `accept` takes. */
async function firstJson(
  urls: URL[],
  endsAt: number,
  accept: (json: Metadata) => boolean = () => true,
): Promise<Metadata | undefined> {
  for (const url of urls) {
    if (endsAt <= Date.now()) break;
    const request = { headers: { accept: 'application/json' }, signal: timeLeft(endsAt) };
    const response = await fetchWithinOrigin(url, request).catch(() => undefined);
    if (!response) continue;
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      continue;
    }
    const json = await readJson(response).catch(() => undefined);
    if (json && typeof json === 'object' && accept(json as Metadata)) return json as Metadata;
  }
  return undefined;
}
