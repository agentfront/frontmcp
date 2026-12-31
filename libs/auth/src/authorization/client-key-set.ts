// The public keys a `dcr.clients` entry publishes at its `jwksUri`.
import { SharedRun } from '@frontmcp/utils';

import { fetchWagKeySet, WagFetchError, type WagFetchDeps } from '../assertion-grants/wag/wag.fetcher';
import type { JSONWebKeySet } from '../common/jwt.types';
import { isLoopbackRedirectUri } from '../utils/redirect-uri.utils';

/** How long a fetched set is used without asking again. */
const MAX_AGE_MS = 10 * 60_000;
/** How long the last set is still used while its address does not answer. */
const MAX_STALE_MS = 60 * 60_000;
/** The address is asked at most this often, whatever keys assertions name. */
const COOLDOWN_MS = 30_000;
/** Statuses that say "later", and nothing of the keys. */
const LATER = [408, 429];

/** The members of a JWK that hold a private or a symmetric key (RFC 7518 §6). */
const SECRET_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k', 'priv'];
const ASYMMETRIC_KEY_TYPES: ReadonlySet<unknown> = new Set(['EC', 'RSA', 'OKP']);

/** Why a set cannot hold the public keys of a client, or undefined. One secret key makes the whole set unusable. */
export function publicKeySetProblem({ keys }: JSONWebKeySet): string | undefined {
  if (keys.length === 0) return 'it has no key';
  const isPublic = (key: object) =>
    ASYMMETRIC_KEY_TYPES.has((key as { kty?: unknown }).kty) && SECRET_MEMBERS.every((member) => !(member in key));
  return keys.every(isPublic) ? undefined : 'it has a key that is not a public RSA, EC or OKP key';
}

/**
 * The keys at one client's `jwksUri`: fetched from the public addresses its host resolves to (or a loopback host over
 * http), without a redirect, and kept for ten minutes. While the address does not answer, or answers 5xx, 408 or 429, the
 * last set counts for an hour at most. Any other answer without a usable set ends it: the client may have withdrawn its
 * keys.
 */
export class ClientKeySet {
  private known?: { jwks: JSONWebKeySet; loadedAt: number };
  private mayAskAt = Number.NEGATIVE_INFINITY;
  private readonly fetching = new SharedRun<JSONWebKeySet>();

  constructor(
    private readonly jwksUri: string,
    private readonly deps: WagFetchDeps & { now?: () => number } = {},
  ) {}

  /**
   * The keys now. `refresh` asks the address again for a key the known set lacks, at most every 30 seconds, or after the
   * wait its `Retry-After` names, ten minutes at most.
   * @throws WagFetchError when no usable set is known
   */
  async keys(refresh: boolean): Promise<JSONWebKeySet> {
    const known = this.knownWithin(MAX_AGE_MS);
    if (known && !refresh) return known;
    const mayAsk = this.fetching.isRunning || this.now() >= this.mayAskAt;
    try {
      if (!mayAsk) throw new Error(`the keys at ${this.jwksUri} could not be read a moment ago`);
      return await this.fetching.join(() => this.fetchKeys());
    } catch (error) {
      const last = this.knownWithin(MAX_STALE_MS);
      if (last) return last;
      throw error;
    }
  }

  private async fetchKeys(): Promise<JSONWebKeySet> {
    this.mayAskAt = this.now() + COOLDOWN_MS;
    // A client on this machine is configured by its own http loopback address; no other one reaches it
    const allowLoopback = new URL(this.jwksUri).protocol === 'http:' && isLoopbackRedirectUri(this.jwksUri);
    try {
      const jwks = await fetchWagKeySet(this.jwksUri, { allowLoopback, production: !allowLoopback }, this.deps);
      const problem = publicKeySetProblem(jwks);
      if (problem) throw new WagFetchError(this.jwksUri, `the key set is not used: ${problem}`, { status: 200 });
      this.known = { jwks, loadedAt: this.now() };
      return jwks;
    } catch (error) {
      const { status, retryAfterSeconds = 0 } = error instanceof WagFetchError ? error : ({} as Partial<WagFetchError>);
      if (status !== undefined && status < 500 && !LATER.includes(status)) this.known = undefined;
      const waitMs = Math.min(retryAfterSeconds * 1000, MAX_AGE_MS);
      this.mayAskAt = Math.max(this.mayAskAt, this.now() + waitMs);
      throw error;
    }
  }

  private knownWithin(ageMs: number): JSONWebKeySet | undefined {
    return this.known && this.now() - this.known.loadedAt < ageMs ? this.known.jwks : undefined;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}
