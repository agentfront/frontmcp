// The token endpoint's decisions on a WAG request itself: its resource, its DPoP binding and its client credentials.
import type { WagEndpointRefusal } from './wag.messages';
import type { WagGrantEntry } from './wag.types';
import type { WagClaims } from './wag.verifier';

/**
 * Whether a request's resource names a canonical one (RFC 8707), as the server normalizes resource URIs.
 * @experimental
 */
export type WagResourceMatcher = (provided: string, canonical: string) => boolean;

/**
 * The one `resource` of a WAG request, or why it is refused: missing, repeated, not an absolute URL, or not this server's.
 * @experimental
 */
export function wagResourceOf(
  value: unknown,
  canonical: string,
  matches: WagResourceMatcher,
): { value: string } | { refusal: WagEndpointRefusal } {
  if (Array.isArray(value) && value.length > 1) return { refusal: 'resource_repeated' };
  const resource: unknown = Array.isArray(value) ? value[0] : value;
  if (resource === undefined || resource === '') return { refusal: 'resource_missing' };
  if (typeof resource !== 'string' || resource.includes('#')) return { refusal: 'resource_invalid' };
  const url = parseUrl(resource);
  if (url === undefined || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
    return { refusal: 'resource_invalid' };
  }
  // A query is accepted only when the canonical resource has the same one
  if (url.search !== (parseUrl(canonical)?.search ?? '')) return { refusal: 'resource_mismatch' };
  if (!matches(resource, canonical)) return { refusal: 'resource_mismatch' };
  return { value: resource };
}

/**
 * Whether an entry may issue a token for `resource`: an entry that lists `resources` issues tokens only for a listed one.
 * @experimental
 */
export function wagResourceListed(
  entry: Pick<WagGrantEntry, 'resources'>,
  resource: string,
  matches: WagResourceMatcher,
): boolean {
  if (entry.resources === undefined) return true;
  return entry.resources.some((listed) => matches(resource, listed));
}

/**
 * Whether a grant bound to a key (`cnf.jkt`) came with a DPoP proof of that key; a grant with no `cnf` always does.
 * @experimental
 */
export function wagProofMatches(claims: WagClaims, dpopJkt: string | undefined): boolean {
  if (!Object.hasOwn(claims, 'cnf')) return true;
  const confirmation = claims['cnf'];
  if (typeof confirmation !== 'object' || confirmation === null) return false;
  const jkt = (confirmation as Record<string, unknown>)['jkt'];
  return typeof jkt === 'string' && jkt === dpopJkt;
}

/**
 * The client credentials a WAG request presents: a bare `client_id` is no credential, and two methods at once are
 * refused before either is checked.
 * @experimental
 */
export interface WagClientCredentialsInput {
  clientSecret?: string;
  clientAssertion?: string;
  /** Whether the request authenticated with both a Basic header and body credentials. */
  basicAndBody?: boolean;
}

/**
 * What the token endpoint does with a WAG request's client credentials: nothing when none are present, refuse more
 * than one method, else authenticate them (they never bind the token).
 * @experimental
 */
export type WagClientCredentialsDecision = 'none' | 'conflicting' | 'authenticate';

/**
 * Decide how a WAG request's client credentials are handled: credentials that are present must authenticate, with one
 * method only.
 * @experimental
 */
export function wagClientCredentials(input: WagClientCredentialsInput): WagClientCredentialsDecision {
  const presented = input.clientSecret !== undefined || input.clientAssertion !== undefined;
  if (!presented) return 'none';
  if (input.basicAndBody || (input.clientSecret !== undefined && input.clientAssertion !== undefined)) {
    return 'conflicting';
  }
  return 'authenticate';
}

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}
