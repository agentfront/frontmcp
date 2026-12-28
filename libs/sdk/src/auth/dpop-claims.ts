import { sha256Hex, StorageNotSupportedError } from '@frontmcp/utils';

import { type FrontMcpLogger, type ScopeEntry } from '../common';
import { describeThrown } from '../duty/describe-thrown';
import { isLongLivedProcess } from '../duty/lease-store';
import { PublicMcpError } from '../errors';
import {
  claimsNotShared,
  claimStorageOf,
  memoryClaimStorageOf,
  tokenClaimStorageOf,
} from '../storage/server-claim-storage';
import { SharedClaims, type OpenClaimStorage } from '../storage/shared-claims';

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
  private claims: SharedClaims;

  /** Proofs are kept in `store`; when it can't claim, in the one `otherStore` answers, else in `memory`. */
  constructor(
    private readonly serverName: string,
    private readonly logger: Pick<FrontMcpLogger, 'warn' | 'error'>,
    private readonly memory: OpenClaimStorage,
    store: OpenClaimStorage = memory,
    private otherStore?: () => OpenClaimStorage | undefined,
  ) {
    this.claims = new SharedClaims(store);
  }

  /** Whether the proof is new. @throws DpopProofNotCheckedError when the store does not say */
  async take(proof: CheckedDpopProof): Promise<boolean> {
    const key = sha256Hex(JSON.stringify([this.serverName, proof.issuer ?? null, proof.key]));
    const ttlSeconds = Math.max(1, Math.ceil(proof.ttlMs / 1000));
    const { claims } = this;
    try {
      return await claims.take(key, ttlSeconds);
    } catch (error) {
      if (error instanceof StorageNotSupportedError) {
        if (this.claims === claims) this.useNextStore(error);
        return this.take(proof);
      }
      this.logger.error(`The store did not say whether a DPoP proof was used: ${describeThrown(error)}`);
      throw new DpopProofNotCheckedError();
    }
  }

  private useNextStore(error: StorageNotSupportedError): void {
    const other = this.otherStore?.();
    this.otherStore = undefined;
    if (!other) this.logger.warn(claimsNotShared('DPoP proofs', `the store can't claim one (${error.message})`));
    this.claims = new SharedClaims(other ?? this.memory);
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
  const inTokenStorage = tokenClaimStorageOf(scope, 'dpop');
  const inServerStore = () => claimStorageOf(scope, 'dpop');
  const store = inTokenStorage ?? inServerStore();
  if (!store && !isLongLivedProcess()) {
    scope.logger.warn(claimsNotShared('DPoP proofs', 'the server has no store its instances share'));
  }
  const claims = new DpopProofClaims(
    scope.metadata.info.name,
    scope.logger,
    memoryClaimStorageOf(scope, 'dpop'),
    store,
    inTokenStorage && inServerStore,
  );
  claimsByScope.set(scope, claims);
  return claims;
}
