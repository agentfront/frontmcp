import { sha256Hex, StorageNotSupportedError } from '@frontmcp/utils';

import { type FrontMcpLogger, type ScopeEntry } from '../common';
import { describeThrown } from '../duty/describe-thrown';
import {
  claimStorageOf,
  isOneOfSeveralInstances,
  NO_SHARED_STORE,
  rememberPerInstance,
} from '../storage/server-claim-storage';
import { CLAIM_CLOCK_SKEW_SECONDS, SharedClaims, type OpenClaimStorage } from '../storage/shared-claims';
import {
  checkWorkflowWebhookSignature,
  WORKFLOW_WEBHOOK_TOLERANCE_SECONDS,
  WorkflowWebhookReplayGuard,
  type SignedWorkflowWebhook,
  type WorkflowWebhookRefusal,
  type WorkflowWebhookRequest,
} from '../workflow/trigger/workflow-webhook.signature';

/**
 * Why a signed request gets no claim: an earlier one has it, this process remembers as many as it can, or the shared
 * store did not say.
 */
export type SignedRequestClaimRefusal = 'replayed' | 'too many' | 'unavailable';

/**
 * Why a signed request has no effect. Its sender gets one answer (401) for a wrong signature and for a request sent
 * before, and only the server's log says which.
 */
export type SignedRequestRefusal = WorkflowWebhookRefusal | SignedRequestClaimRefusal;

/** What tells the claims of one server's scope from those of others in the same store. */
export interface SignedRequestClaimOwner {
  serverName: string;
  scopeId: string;
}

/** An endpoint of a scope that takes signed requests. A workflow and a channel may have one name, hence the kind. */
export interface SignedRequestEndpoint {
  kind: 'workflow' | 'channel' | 'events';
  name: string;
}

/** The store every instance of the server claims in. */
export interface SignedRequestClaimStore {
  open: OpenClaimStorage;
  /**
   * Told why the store can't claim, before this process's memory takes its place. Where that is not accepted it throws,
   * and the requests are refused.
   */
  settle: (reason: string) => void;
}

/**
 * The signed requests a scope's endpoints took, so each one has its effect (a run, a channel message, a published
 * event) at most once: across every instance that shares the store, else within this process. A request is claimed
 * before its effect and its claim is never given back, so one whose effect failed is refused when it is sent again;
 * the sender signs a new one.
 */
export class SignedRequestClaims {
  private readonly inProcess = new Map<string, WorkflowWebhookReplayGuard>();
  private shared?: SharedClaims;

  /** Without `store`, claims are kept in this process's memory. */
  constructor(
    private readonly owner: SignedRequestClaimOwner,
    private readonly logger: Pick<FrontMcpLogger, 'error'>,
    private readonly store?: SignedRequestClaimStore,
  ) {
    this.shared = store && new SharedClaims(store.open);
  }

  /** Check a request's signature, then claim it; answers why it may have no effect, if so. */
  async take(
    endpoint: SignedRequestEndpoint,
    request: WorkflowWebhookRequest,
    secret: string,
  ): Promise<SignedRequestRefusal | undefined> {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const signed = checkWorkflowWebhookSignature(request, secret, nowSeconds);
    return typeof signed === 'string' ? signed : this.claim(endpoint, signed, nowSeconds);
  }

  /** Claim a request whose signature was checked at `nowSeconds`; answers why it may have no effect, if so. */
  async claim(
    endpoint: SignedRequestEndpoint,
    signed: SignedWorkflowWebhook,
    nowSeconds: number,
  ): Promise<SignedRequestClaimRefusal | undefined> {
    const { shared } = this;
    if (shared) {
      try {
        return (await this.claimInStore(shared, endpoint, signed, nowSeconds)) ? undefined : 'replayed';
      } catch (error) {
        try {
          this.claimInProcess(error);
        } catch (refusal) {
          this.logger.error(`The store did not claim a signed request: ${describeThrown(refusal)}`);
          return 'unavailable';
        }
      }
    }
    return this.guardOf(endpoint).claim(signed.signature, signed.timestamp, nowSeconds);
  }

  /**
   * Claim in memory from now on, where the store has no write for one caller only.
   *
   * @throws whatever else the store failed with, and what `settle` refuses it with
   */
  private claimInProcess(error: unknown): void {
    if (!(error instanceof StorageNotSupportedError)) throw error;
    if (!this.shared) return;
    this.store?.settle(`the store can't claim a request (${error.message})`);
    this.shared = undefined;
  }

  private claimInStore(
    shared: SharedClaims,
    { kind, name }: SignedRequestEndpoint,
    { signature, timestamp }: SignedWorkflowWebhook,
    nowSeconds: number,
  ): Promise<boolean> {
    const { serverName, scopeId } = this.owner;
    const key = sha256Hex(JSON.stringify([kind, serverName, scopeId, name, signature]));
    // The timestamp is accepted for the whole of its last second, hence one more
    const ttlSeconds = timestamp + WORKFLOW_WEBHOOK_TOLERANCE_SECONDS + 1 + CLAIM_CLOCK_SKEW_SECONDS - nowSeconds;
    return shared.take(key, ttlSeconds);
  }

  private guardOf({ kind, name }: SignedRequestEndpoint): WorkflowWebhookReplayGuard {
    const key = `${kind}:${name}`;
    let guard = this.inProcess.get(key);
    if (!guard) {
      guard = new WorkflowWebhookReplayGuard();
      this.inProcess.set(key, guard);
    }
    return guard;
  }
}

const SIGNED_REQUESTS = 'Signed requests to webhook workflows, webhook channels and the events publish endpoint';

const claimsByScope = new WeakMap<ScopeEntry, SignedRequestClaims>();

/** The claims in the server's own store, which every endpoint of the scope shares; made on first use. */
export function signedRequestClaimsOf(scope: ScopeEntry): SignedRequestClaims {
  let claims = claimsByScope.get(scope);
  if (!claims) {
    claims = claimsInServerStore(scope);
    claimsByScope.set(scope, claims);
  }
  return claims;
}

/** The claims in the server's own store ({@link claimStorageOf}); in memory where {@link rememberPerInstance} allows it. */
function claimsInServerStore(scope: ScopeEntry): SignedRequestClaims {
  const openStore = claimStorageOf(scope, 'webhook');
  const settle = (reason: string) => rememberPerInstance(scope, SIGNED_REQUESTS, reason);
  if (!openStore && isOneOfSeveralInstances()) settle(NO_SHARED_STORE);
  const owner = { serverName: scope.metadata.info.name, scopeId: scope.id };
  return new SignedRequestClaims(owner, scope.logger, openStore && { open: openStore, settle });
}
