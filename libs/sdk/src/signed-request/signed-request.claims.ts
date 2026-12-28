import { sha256Hex, StorageNotSupportedError } from '@frontmcp/utils';

import { type FrontMcpLogger, type ScopeEntry } from '../common';
import { describeThrown } from '../duty/describe-thrown';
import { isLongLivedProcess } from '../duty/lease-store';
import { claimsNotShared, claimStorageOf } from '../storage/server-claim-storage';
import { SharedClaims, type OpenClaimStorage } from '../storage/shared-claims';
import {
  checkWorkflowWebhookSignature,
  WORKFLOW_WEBHOOK_TOLERANCE_SECONDS,
  WorkflowWebhookReplayGuard,
  type SignedWorkflowWebhook,
  type WorkflowWebhookRefusal,
  type WorkflowWebhookRequest,
} from '../workflow/trigger/workflow-webhook.signature';

/** How far apart the clocks of two instances may be for a claim to hold on both, in seconds. */
const CLAIM_CLOCK_SKEW_SECONDS = 60;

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

/**
 * The signed requests a scope's endpoints took, so each one has its effect (a run, a channel message, a published
 * event) at most once: across every instance that shares the store, else within this process. A request is claimed
 * before its effect and its claim is never given back, so one whose effect failed is refused when it is sent again;
 * the sender signs a new one.
 */
export class SignedRequestClaims {
  private readonly inProcess = new Map<string, WorkflowWebhookReplayGuard>();
  private shared?: SharedClaims;

  /** Without `openStore`, claims are kept in this process's memory. */
  constructor(
    private readonly owner: SignedRequestClaimOwner,
    private readonly logger: Pick<FrontMcpLogger, 'warn' | 'error'>,
    openStore?: OpenClaimStorage,
  ) {
    this.shared = openStore && new SharedClaims(openStore);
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
        if (!(error instanceof StorageNotSupportedError)) {
          this.logger.error(`The store did not claim a signed request: ${describeThrown(error)}`);
          return 'unavailable';
        }
        this.claimInProcess(error);
      }
    }
    return this.guardOf(endpoint).claim(signed.signature, signed.timestamp, nowSeconds);
  }

  /** Claim in memory from now on, since the store has no write that succeeds for one caller only. */
  private claimInProcess(error: StorageNotSupportedError): void {
    if (!this.shared) return;
    this.shared = undefined;
    this.logger.warn(notShared(`the store can't claim a request (${error.message})`));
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

/** The claims in the server's own store ({@link claimStorageOf}); in memory without one, as the log then says. */
function claimsInServerStore(scope: ScopeEntry): SignedRequestClaims {
  const { logger } = scope;
  const openStore = claimStorageOf(scope, 'webhook');
  if (!openStore && !isLongLivedProcess()) logger.warn(notShared('the server has no store its instances share'));
  return new SignedRequestClaims({ serverName: scope.metadata.info.name, scopeId: scope.id }, logger, openStore);
}

function notShared(reason: string): string {
  return claimsNotShared(
    'Signed requests to webhook workflows, webhook channels and the events publish endpoint',
    reason,
  );
}
