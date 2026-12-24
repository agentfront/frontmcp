import type { DpopOptions } from '../options';
import { DpopProofError, tokenBindingOf, verifyDpopProof } from './dpop';
import { DPOP_SIGNING_ALGORITHMS } from './dpop.constants';

/** A verified access token, and what the request that presents it sends to use it. */
export interface TokenBindingCheck {
  /** The access token the request presents. */
  token?: string;
  /** The scheme the token came with: `DPoP` for a sender-constrained token (RFC 9449 §7.1), else `Bearer`. */
  tokenScheme?: 'bearer' | 'dpop';
  /** The request's `DPoP` header, as sent (several are joined with commas). */
  dpopHeader?: string;
  /** The claims the token was verified with. */
  claims: Record<string, unknown> | undefined;
  /** The server's `auth.dpop`; without it no token bound to a key is accepted. */
  dpop?: DpopOptions;
  /** The request's HTTP method. */
  method: string;
  /** The URL the request was sent to; asked for when there is a proof to check. */
  url: () => string;
  /** Claim the `jti` of a proof once; see `DpopProofCheck`. */
  claimOnce?: (key: string, ttlMs: number) => Promise<boolean>;
}

/** Why a request may not use the access token it presents: the error of its 401, and what a DPoP challenge names. */
export type TokenBindingRefusal =
  | { error: 'invalid_token'; description: string }
  | { error: 'invalid_dpop_proof'; description: string; algorithms: readonly string[] };

/**
 * Whether a request may use the verified access token it presents: undefined when it may.
 *
 * A token bound to a key (`cnf.jkt`, RFC 9449 §6) is sender-constrained: it is accepted only with the `DPoP` scheme
 * and a proof by that key for this request (RFC 9449 §4.3, §7), never as a bearer token (§7.2), and only where
 * `auth.dpop` is set. A token presented with the `DPoP` scheme must be bound, and `auth.dpop.required` refuses every
 * token that is not. A token bound to anything else, such as a client certificate, is refused: nothing here checks it.
 */
export async function checkTokenBinding(check: TokenBindingCheck): Promise<TokenBindingRefusal | undefined> {
  const { token, tokenScheme, dpopHeader, dpop } = check;
  const binding = tokenBindingOf(check.claims);
  const invalidToken = (description: string): TokenBindingRefusal => ({ error: 'invalid_token', description });

  if (binding === 'unsupported') return invalidToken('The access token is bound to a key this server cannot check');
  if (binding === undefined) {
    if (tokenScheme === 'dpop') return invalidToken('The access token is not bound to a DPoP key');
    return dpop?.required ? invalidToken('This server requires a DPoP-bound access token') : undefined;
  }
  if (tokenScheme !== 'dpop') return invalidToken('A DPoP-bound access token must be sent with the DPoP scheme');
  if (!dpop) return invalidToken('This server does not accept DPoP-bound access tokens');

  try {
    if (!dpopHeader || dpopHeader.includes(',')) throw new DpopProofError('malformed');
    await verifyDpopProof({
      proof: dpopHeader,
      method: check.method,
      url: check.url(),
      accessToken: token,
      expectedJkt: binding.jkt,
      algorithms: dpop.algorithms,
      maxAgeSeconds: dpop.proofMaxAgeSeconds,
      claimOnce: check.claimOnce,
    });
    return undefined;
  } catch (err) {
    if (!(err instanceof DpopProofError)) throw err;
    const algorithms = dpop.algorithms ?? DPOP_SIGNING_ALGORITHMS;
    return { error: 'invalid_dpop_proof', description: err.message, algorithms };
  }
}
