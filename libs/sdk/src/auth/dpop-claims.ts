import { sha256Hex } from '@frontmcp/utils';

import { type FrontMcpLogger, type ScopeEntry } from '../common';
import { describeThrown } from '../duty/describe-thrown';
import { PublicMcpError } from '../errors';
import { serverClaimsOf, tokenClaimStorageOf } from '../storage/server-claim-storage';
import { type SharedClaims } from '../storage/shared-claims';

/** The store did not say whether a DPoP proof is new, so the request is refused (503): it may be sent with a new proof. */
export class DpopProofNotCheckedError extends PublicMcpError {
  constructor() {
    super(
      'The server cannot check now whether this DPoP proof was used. Retry with a new proof.',
      'DPOP_PROOF_NOT_CHECKED',
      503,
    );
  }
}

/** A proof whose signature, key, token and request were checked, so only its first use is left to ask for. */
export interface CheckedDpopProof {
  /** The hash of the proof's key and `jti`. */
  key: string;
  /** The issuer of the access token it presents. */
  issuer?: unknown;
  /** How long it could still be accepted. */
  ttlMs: number;
}

/** The DPoP proofs a server took, so each one is accepted once by all of its instances that share a store. */
export class DpopProofClaims {
  constructor(
    private readonly serverName: string,
    private readonly logger: Pick<FrontMcpLogger, 'error'>,
    private readonly claims: SharedClaims,
  ) {}

  /** Whether the proof is new. @throws DpopProofNotCheckedError when the store does not say */
  async take(proof: CheckedDpopProof): Promise<boolean> {
    const key = sha256Hex(JSON.stringify([this.serverName, proof.issuer ?? null, proof.key]));
    const ttlSeconds = Math.max(1, Math.ceil(proof.ttlMs / 1000));
    try {
      return await this.claims.take(key, ttlSeconds);
    } catch (error) {
      this.logger.error(`The store did not say whether a DPoP proof was used: ${describeThrown(error)}`);
      throw new DpopProofNotCheckedError();
    }
  }
}

const claimsByScope = new WeakMap<ScopeEntry, DpopProofClaims>();

/**
 * The proofs a scope took: in the `auth.tokenStorage` of local and remote mode, else in the server's own store, as its
 * signed requests are. Chosen when the server starts, so its log says when its instances share no store.
 */
export function dpopProofClaimsOf(scope: ScopeEntry): DpopProofClaims {
  const existing = claimsByScope.get(scope);
  if (existing) return existing;
  const shared = serverClaimsOf(scope, 'dpop', 'DPoP proofs', tokenClaimStorageOf(scope, 'dpop'));
  const claims = new DpopProofClaims(scope.metadata.info.name, scope.logger, shared);
  claimsByScope.set(scope, claims);
  return claims;
}
