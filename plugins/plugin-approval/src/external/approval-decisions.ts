/**
 * What an external approval system's decision does: an approval recorded under the tool's policy, or a denial.
 *
 * @module @frontmcp/plugin-approval
 */

import type { FrontMcpLogger } from '@frontmcp/sdk';
import { sha256Hex } from '@frontmcp/utils';

import { ApprovalError } from '../approval';
import { isPrincipalFormId } from '../approval.identity';
import { checkGrantAgainstPolicy } from '../approval/policy';
import type { ApprovalRequirementLookup } from '../services/approval.service';
import type { ApprovalStore, GrantApprovalOptions } from '../stores/approval-store.interface';
import { ApprovalScope, type ApprovalContext, type ApprovalGrantor, type ToolApprovalRequirement } from '../types';

/** A call the gate refused for want of an approval, which an external system is asked about. */
export interface PendingApprovalCall {
  toolId: string;
  toolName: string;
  sessionId: string;
  userId?: string;
  /** Whether the caller is signed in; an anonymous one has a user id too, for its session or call alone. */
  isSignedIn?: boolean;
  context?: ApprovalContext;
  requirement: ToolApprovalRequirement;
  /** The arguments as the client sent them, and their digest; without them when they are nested too deep to write. */
  arguments?: Record<string, unknown>;
  argumentsDigest?: string;
  /** The caller's access token, sent only where an option asks for it. */
  accessToken?: string;
  signal?: AbortSignal;
}

/** What an external system decided for a call: run it, refuse it as denied, or refuse it as still pending. */
export type ExternalApprovalOutcome = 'approved' | 'denied' | 'pending';

/** Asks an external approval system about a call the gate would refuse. */
export interface ExternalApprover {
  /** How it asks, as the audit trail names it. */
  readonly via: 'webhook' | 'recheck';
  requestApproval(call: PendingApprovalCall): Promise<ExternalApprovalOutcome>;
}

/** Who an approval or denial is for. */
export interface DecisionSubject {
  toolId: string;
  sessionId: string;
  userId?: string;
  context?: ApprovalContext;
  /** The digest of the one call's arguments a decision is for; without it, a decision is for any call of the tool. */
  argumentsDigest?: string;
}

export interface ExternalDecision {
  scope?: ApprovalScope;
  ttlMs?: number;
  decidedBy?: ApprovalGrantor;
  reason?: string;
}

/** The most bytes of arguments a request to an external system carries; larger ones are named by their digest alone. */
const MAX_REQUEST_ARGUMENT_BYTES = 16 * 1024;

/** The arguments of a call as a request names them. */
export interface RequestedArguments {
  arguments?: Record<string, unknown>;
  argumentsDigest?: string;
  /** `true` when the arguments are left out for their size or depth, or by `includeArguments: false` */
  argumentsOmitted?: boolean;
}

export function requestedArgumentsOf(call: PendingApprovalCall, include: boolean): RequestedArguments {
  const { arguments: sent, argumentsDigest } = call;
  if (argumentsDigest === undefined) return { argumentsOmitted: true };
  const fits = new TextEncoder().encode(JSON.stringify(sent)).byteLength <= MAX_REQUEST_ARGUMENT_BYTES;
  return include && fits ? { arguments: sent, argumentsDigest } : { argumentsDigest, argumentsOmitted: true };
}

/** What a decision on the call is for: this call alone for an `alwaysPrompt` tool, else any call of the tool. */
export function decisionSubjectOf(call: PendingApprovalCall): DecisionSubject {
  const { toolId, sessionId, userId, context, requirement, argumentsDigest } = call;
  return { toolId, sessionId, userId, context, ...(requirement.alwaysPrompt && { argumentsDigest }) };
}

/**
 * A request's id, naming neither caller nor tool: the same for every call of one caller to one tool, or, for an
 * `alwaysPrompt` tool, for every call with the same arguments.
 */
export function pendingRequestKey(
  subject: Pick<DecisionSubject, 'toolId' | 'sessionId' | 'userId' | 'argumentsDigest'>,
): string {
  const { toolId, sessionId, userId, argumentsDigest } = subject;
  const parts = [toolId, sessionId, userId ?? null, ...(argumentsDigest ? [argumentsDigest] : [])];
  // A principal-form user's request id is tagged, so no request id from before it had that form can equal it.
  const tagged = subject.userId !== undefined && isPrincipalFormId(subject.userId) ? ['caller', ...parts] : parts;
  return sha256Hex(JSON.stringify(tagged));
}

/** The session, user and context a grant of `scope` is stored for, as `this.approval` stores it. */
function grantTarget(scope: ApprovalScope, subject: DecisionSubject): Partial<GrantApprovalOptions> | undefined {
  const { sessionId, userId, context } = subject;
  switch (scope) {
    case ApprovalScope.SESSION:
      return { sessionId };
    case ApprovalScope.USER:
      return userId ? { userId } : undefined;
    case ApprovalScope.TIME_LIMITED:
      return { sessionId, userId };
    case ApprovalScope.CONTEXT_SPECIFIC:
      return context ? { context, sessionId, userId } : undefined;
    default:
      return undefined;
  }
}

/** Records external decisions in the plugin's store. */
export class ApprovalDecisionRecorder {
  constructor(
    private readonly store: ApprovalStore,
    private readonly requirementOf: ApprovalRequirementLookup,
    private readonly logger: FrontMcpLogger,
  ) {}

  /**
   * Records an approval, held to the tool's `allowedScopes` and `maxTtlMs` like one granted through `this.approval`.
   * Returns `false`, and records nothing, for one the policy refuses or that can't be stored for this caller (a
   * `user` approval for a caller with no user).
   */
  async approve(subject: DecisionSubject, decision: ExternalDecision, origin: string): Promise<boolean> {
    const requirement = this.requirementOf(subject.toolId);
    const scope = decision.scope ?? requirement?.defaultScope ?? ApprovalScope.SESSION;
    const target = grantTarget(scope, subject);
    if (!target) {
      this.logger.warn(
        `ApprovalPlugin: the ${origin} approval of ${subject.toolId} was not recorded: no ${scope} to grant it to`,
      );
      return false;
    }
    try {
      const ttlMs = checkGrantAgainstPolicy(subject.toolId, scope, decision.ttlMs, requirement);
      await this.store.grantApproval({
        toolId: subject.toolId,
        scope,
        ttlMs,
        ...target,
        grantedBy: { ...(decision.decidedBy ?? { source: 'api', method: 'api' }), origin },
        reason: decision.reason,
        argumentsDigest: subject.argumentsDigest,
      });
      return true;
    } catch (error) {
      if (!(error instanceof ApprovalError)) throw error;
      this.logger.warn(
        `ApprovalPlugin: the ${origin} approval of ${subject.toolId} was not recorded: ${error.message}`,
      );
      return false;
    }
  }

  /** Records a denial of the tool for the caller's session, lasting `ttlMs`. */
  async deny(subject: DecisionSubject, decision: ExternalDecision, ttlMs: number, origin: string): Promise<void> {
    if (!this.store.denyApproval) {
      this.logger.warn(
        `ApprovalPlugin: the ${origin} denial of ${subject.toolId} was not recorded: the store keeps no denials`,
      );
      return;
    }
    await this.store.denyApproval({
      toolId: subject.toolId,
      scope: ApprovalScope.SESSION,
      ttlMs,
      sessionId: subject.sessionId,
      userId: subject.userId,
      grantedBy: { ...(decision.decidedBy ?? { source: 'api', method: 'api' }), origin },
      reason: decision.reason,
    });
  }
}
