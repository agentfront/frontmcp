/**
 * Why a Workload Authorization Grant was refused.
 * @experimental
 */
export type WagRefusal =
  | 'malformed'
  | 'wrong_type'
  | 'alg_not_allowed'
  | 'untrusted_issuer'
  | 'ambiguous_entry'
  | 'entry_disabled'
  | 'entry_pending'
  | 'invalid_signature'
  | 'key_fetch_failed'
  | 'wrong_audience'
  | 'expired'
  | 'not_yet_valid'
  | 'iat_in_future'
  | 'lifetime_exceeded'
  | 'missing_claim'
  | 'invalid_claim'
  | 'wrong_aud_tenant'
  | 'denied_by_policy'
  | 'policy_failed';

/**
 * Who must act on a refusal (WAG §7): this server's administrator, the issuing platform, or nobody yet (retry).
 * @experimental
 */
export type WagRefusalActor = 'administrator' | 'platform' | 'retry';

/**
 * Every refusal reason, with who must act on it.
 * @experimental
 */
export const WAG_REFUSAL_ACTORS: Readonly<Record<WagRefusal, WagRefusalActor>> = Object.freeze({
  malformed: 'platform',
  wrong_type: 'platform',
  alg_not_allowed: 'platform',
  untrusted_issuer: 'administrator',
  ambiguous_entry: 'administrator',
  entry_disabled: 'administrator',
  entry_pending: 'administrator',
  invalid_signature: 'platform',
  key_fetch_failed: 'retry',
  wrong_audience: 'platform',
  expired: 'platform',
  not_yet_valid: 'platform',
  iat_in_future: 'platform',
  lifetime_exceeded: 'platform',
  missing_claim: 'platform',
  invalid_claim: 'platform',
  wrong_aud_tenant: 'administrator',
  denied_by_policy: 'administrator',
  policy_failed: 'retry',
});

/**
 * Who must act on `reason`.
 * @experimental
 */
export function wagRefusalActor(reason: WagRefusal): WagRefusalActor {
  return WAG_REFUSAL_ACTORS[reason];
}

/**
 * A refused Workload Authorization Grant, naming the check that refused it.
 * @experimental
 */
export class WagError extends Error {
  readonly actor: WagRefusalActor;
  /** The entry the grant matched, when the refusal came after the lookup. */
  entryId?: string;
  /** Milliseconds spent getting the entry's keys, when the refusal came after the lookup. */
  keyFetchMs?: number;

  constructor(
    readonly reason: WagRefusal,
    options?: { cause?: unknown },
  ) {
    super(`The workload authorization grant was refused: ${reason}`, options);
    this.name = 'WagError';
    this.actor = wagRefusalActor(reason);
  }
}
