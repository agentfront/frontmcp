import type { Reference } from '@frontmcp/sdk';
import { canonicalJson, sha256Hex } from '@frontmcp/utils';

import { argumentsHashOf } from '../runs/run-journal';
import type { CodeCallApprovalLedger } from './approval-ledger';
import type { ApprovalCall } from './review-rules';
import type { ScriptTools } from './script-tools';

/** An approval or denial in the Approval plugin's store, as CodeCall reads it. */
export interface ApprovalRecordView {
  state: string;
  scope: string;
  grantedAt: number;
  sessionId?: string;
  userId?: string;
  context?: { type: string; identifier: string };
  metadata?: Record<string, unknown>;
}

/** The Approval plugin's `this.approval` for the caller, as CodeCall reads it: CodeCall does not depend on the plugin. */
export interface ApprovalServiceView {
  queryApprovals(query: { toolId: string; states: string[]; includeExpired: boolean }): Promise<ApprovalRecordView[]>;
}

/** `@frontmcp/plugin-approval`'s `ApprovalServiceToken`. */
export const ApprovalServiceViewToken = Symbol.for('plugin:approval:service') as Reference<ApprovalServiceView>;

/**
 * What a person approves. `id` covers this script, this call's tool and arguments, and the review policy version; the
 * Approval plugin's record binds the caller and the expiry. A grant of it lets one call run, or the grant's
 * `metadata.maxCalls` calls. `anyArgumentsId` covers any arguments of this tool in this script, for the grant's
 * `metadata.maxCalls` calls. Without a tool, `id` covers one run of the whole script, with the tools its names reach.
 */
export interface CodeCallApprovalReference {
  id: string;
  toolName?: string;
  argumentsHash?: string;
  anyArgumentsId?: string;
}

export type CodeCallApprovalState = 'approved' | 'denied' | 'missing';

/** A grant in the Approval plugin's store: its name, unique per grant, and when it stops counting here (epoch ms). */
export interface RecordedGrant {
  grantKey: string;
  countsUntil: number;
}

export interface ReviewApprovalsOptions {
  scriptHash: string;
  policyVersion: string;
  /** How long a grant counts after it was granted. */
  maxAgeMs: number;
  /** The Approval plugin's service for this caller, when the plugin is installed. */
  service?: ApprovalServiceView;
  /** The context the server set for this caller (`authInfo.extra.approvalContext`), for context-specific grants. */
  approvalContext?: { type: string; identifier: string };
  /** Approval ids a person approved during this request, through elicitation; a call's is spent by the call it lets run. */
  granted: Set<string>;
  /** Called when an approval, of a person in this request or in the Approval plugin's store, is found to count. */
  onApproved?: () => void;
  /** Called when the call at `callIndex` spends an approval in `granted`. */
  onSpent?: (approvalId: string, callIndex: number) => void;
  /** What the Approval plugin's grants let through; without it, none of them counts. */
  ledger?: CodeCallApprovalLedger;
  /** The run the approvals are for, which holds a grant of its whole script for itself and its resumes. */
  runId?: string;
  /** Whether the approvals are for that run only: those of the corrected call of a paused run. */
  forRunOnly?: boolean;
  /** Whether the run is over: a call still asked about does not run, so it spends no approval. */
  isOver?: () => boolean;
}

const APPROVAL_ID_PREFIX = 'codecall:approval:';
const APPROVED = 'approved';
const DENIED = 'denied';
const CONTEXT_SPECIFIC = 'context_specific';
const TIME_LIMITED = 'time_limited';

function approvalIdOf(subject: Record<string, unknown>): string {
  return `${APPROVAL_ID_PREFIX}${sha256Hex(canonicalJson(subject))}`;
}

/** The tool an approval is for: the name the script calls it by, and the tool that name reaches. */
function calledToolOf({ toolName, fullName }: ApprovalCall): Record<string, string> {
  return { toolName, ...(fullName !== undefined && { fullName }) };
}

/** The calls a grant lets run: its `metadata.maxCalls` when that is a positive integer, else `otherwise`. */
function maxCallsOf(record: ApprovalRecordView, otherwise: number): number {
  const maxCalls = record.metadata?.['maxCalls'];
  return typeof maxCalls === 'number' && Number.isInteger(maxCalls) && maxCalls > 0 ? maxCalls : otherwise;
}

/** The approvals of one run: the references it asks for, and the grants it finds and spends. */
export class ReviewApprovals {
  constructor(private readonly options: ReviewApprovalsOptions) {}

  /** What every approval of the script names; those for one run only name that run too. */
  private get scriptSubject(): Record<string, string> {
    const { scriptHash, policyVersion, runId, forRunOnly } = this.options;
    return { scriptHash, policyVersion, ...(forRunOnly && runId !== undefined && { runId }) };
  }

  /** The reference for the whole script, when a reviewer asked for approval of it, with the tools its names reach. */
  scriptReferenceFor(tools: ScriptTools['names'] = {}): CodeCallApprovalReference {
    return { id: approvalIdOf({ ...this.scriptSubject, tools }) };
  }

  /** The reference for a call. */
  referenceFor(call: ApprovalCall): CodeCallApprovalReference {
    const argumentsHash = argumentsHashOf(call.args);
    const subject = { ...this.scriptSubject, ...calledToolOf(call) };
    return {
      id: approvalIdOf({ ...subject, argumentsHash }),
      toolName: call.toolName,
      argumentsHash,
      anyArgumentsId: approvalIdOf(subject),
    };
  }

  /** The reference for a call over a budget: that call at its place in the run, and that budget, apart from review's. */
  budgetReferenceFor(call: ApprovalCall & { callIndex?: number }, budget: string): CodeCallApprovalReference {
    const argumentsHash = argumentsHashOf(call.args);
    const { scriptHash } = this.options;
    const subject: Record<string, string> = { scriptHash, budget, ...calledToolOf(call), argumentsHash };
    if (call.callIndex !== undefined) subject['callIndex'] = String(call.callIndex);
    return { id: approvalIdOf(subject), toolName: call.toolName, argumentsHash };
  }

  /** Whether a person approved or refused the reference; with `consume`, a call's approval is spent by that call. */
  async stateOf(
    reference: CodeCallApprovalReference,
    consume: boolean,
    callIndex?: number,
  ): Promise<CodeCallApprovalState> {
    const state = await this.readState(reference, consume, callIndex);
    if (state === APPROVED) this.options.onApproved?.();
    return state;
  }

  private async readState(
    reference: CodeCallApprovalReference,
    consume: boolean,
    callIndex: number | undefined,
  ): Promise<CodeCallApprovalState> {
    if (this.grantedInRequest(reference, consume, callIndex)) return APPROVED;
    const exact = await this.recordsOf(reference.id);
    if (exact.some((record) => record.state === DENIED)) return DENIED;
    const exactGrants = exact.filter((record) => record.state === APPROVED);
    if (!reference.toolName) return (await this.holdsScriptGrant(reference.id, exactGrants)) ? APPROVED : 'missing';
    if (await this.spendsCallGrant(reference.id, exactGrants, 1, consume)) return APPROVED;
    if (!reference.anyArgumentsId) return 'missing';
    const limited = await this.recordsOf(reference.anyArgumentsId);
    if (limited.some((record) => record.state === DENIED)) return DENIED;
    const limitedGrants = limited.filter((record) => record.state === APPROVED);
    return (await this.spendsCallGrant(reference.anyArgumentsId, limitedGrants, 0, consume)) ? APPROVED : 'missing';
  }

  /** The Approval plugin's grants of exactly this reference that still count, or `denied` when a person refused it. */
  async recordedGrantsOf(reference: CodeCallApprovalReference): Promise<RecordedGrant[] | typeof DENIED> {
    const records = await this.recordsOf(reference.id);
    if (records.some((record) => record.state === DENIED)) return DENIED;
    return records.filter((record) => record.state === APPROVED).map((record) => this.grantOf(reference.id, record));
  }

  private grantedInRequest(reference: CodeCallApprovalReference, consume: boolean, callIndex?: number): boolean {
    const { granted, onSpent } = this.options;
    if (!granted.has(reference.id) || (consume && this.options.isOver?.())) return false;
    if (consume && reference.toolName) {
      granted.delete(reference.id);
      if (callIndex !== undefined) onSpent?.(reference.id, callIndex);
    }
    return true;
  }

  /** Whether a grant of `approvalId` has a call left: with `consume`, that call is counted against it. */
  private async spendsCallGrant(
    approvalId: string,
    grants: readonly ApprovalRecordView[],
    defaultMaxCalls: number,
    consume: boolean,
  ): Promise<boolean> {
    const { ledger } = this.options;
    if (!ledger) return false;
    for (const record of grants) {
      const maxCalls = maxCallsOf(record, defaultMaxCalls);
      if (maxCalls === 0) continue;
      const { grantKey, countsUntil } = this.grantOf(approvalId, record);
      if (consume && this.options.isOver?.()) return false;
      const hasCallLeft = consume
        ? await ledger.spendCall(grantKey, maxCalls, countsUntil)
        : (await ledger.callsOf(grantKey)) < maxCalls;
      if (hasCallLeft) return true;
    }
    return false;
  }

  /** Whether this run holds a grant of its whole script: the first run to find a grant holds it. */
  private async holdsScriptGrant(approvalId: string, grants: readonly ApprovalRecordView[]): Promise<boolean> {
    const { ledger, runId } = this.options;
    if (!ledger || !runId) return false;
    for (const record of grants) {
      const { grantKey, countsUntil } = this.grantOf(approvalId, record);
      if (await ledger.holdForRun(grantKey, runId, countsUntil)) return true;
    }
    return false;
  }

  /** A grant is named as the Approval plugin stores its record: by owner, context and time limit, then its grant time. */
  private grantOf(approvalId: string, record: ApprovalRecordView): RecordedGrant {
    const { grantedAt, sessionId = null, userId = null, context, scope } = record;
    const owner = canonicalJson({
      sessionId,
      userId,
      context: context ? [context.type, context.identifier] : null,
      timeLimited: scope === TIME_LIMITED && !context,
    });
    return { grantKey: `${approvalId}:${grantedAt}:${owner}`, countsUntil: grantedAt + this.options.maxAgeMs };
  }

  /** The records of the approval that still count, the oldest grant first. */
  private async recordsOf(approvalId: string): Promise<ApprovalRecordView[]> {
    const { service, maxAgeMs, approvalContext } = this.options;
    if (!service) return [];
    const records = await service.queryApprovals({
      toolId: approvalId,
      states: [APPROVED, DENIED],
      includeExpired: false,
    });
    const oldestGrant = Date.now() - maxAgeMs;
    return records
      .filter(
        (record) =>
          record.grantedAt >= oldestGrant &&
          (record.scope !== CONTEXT_SPECIFIC ||
            (record.context?.type === approvalContext?.type &&
              record.context?.identifier === approvalContext?.identifier)),
      )
      .sort((left, right) => left.grantedAt - right.grantedAt);
  }
}
