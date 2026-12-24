// file: libs/plugins/src/codecall/tools/invoke.tool.ts
import type { CallToolResult } from '@frontmcp/protocol';
import {
  failureOf,
  getCallSurface,
  passesThroughCallTool,
  Tool,
  ToolContext,
  ToolNotFoundError,
  type ToolEntry,
} from '@frontmcp/sdk';
import { sha256Hex } from '@frontmcp/utils';

import { budgetCallerOf, BudgetMeter, type BudgetCall, type BudgetVerdict } from '../budgets/budget-meter';
import { CodeCallBudgetStoreToken } from '../budgets/budget-store';
import CodeCallConfig from '../providers/code-call.config';
import {
  approvalAnswerSchema,
  approvalQuestionOf,
  clientCanElicit,
  inApprovalScope,
  MAX_APPROVALS_ASKED,
  NOT_SHOWN_REASON,
  type ApprovalSubject,
} from '../review/approval-elicitation';
import { CodeCallApprovalLedgerToken } from '../review/approval-ledger';
import { approvalsOf, createRunReview, reviewContextOf } from '../review/create-run-review';
import { ApprovalServiceViewToken } from '../review/review-approvals';
import { invocationScriptOf, reviewInvocation } from '../review/review-invocation';
import { reviewResultOf, type CodeCallReviewResult } from '../review/review-result';
import CodeCallReviewService from '../review/review.service';
import type { PendingApproval, RunReview } from '../review/run-review';
import { requestKeyOf, runScopeOf } from '../runs/run-continuation';
import {
  asCodeCallDispatch,
  callNamesOf,
  checkCodeCallToolAccess,
  isBlockedSelfReference,
  isJudgedTool,
  type CodeCallToolAccess,
} from '../security';
import { hidingFromCaller, isOutOfReach } from '../security/codecall-discovery-authorities';
import { AuditLoggerService } from '../services/audit-logger.service';
import { requestCancelledError, untilCancelled } from '../utils/request-cancelled';
import { reachedToolOf, toolNoLongerAllowed } from './allowed-tools';
import { CallInRequest } from './call-in-request';
import {
  invokeToolDescription,
  invokeToolInputSchema,
  type InvokeToolInput,
  type InvokeToolOutput,
} from './invoke.schema';
import { keptAnswersLimitError } from './paused-runs';

/**
 * Build an MCP error response in CallToolResult format.
 */
function buildErrorResult(message: string): CallToolResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

/** One message for a tool the caller may not call and for no such tool, so an answer never tells the two apart. */
function notAvailable(toolName: string): CallToolResult {
  return buildErrorResult(`Tool "${toolName}" is not available. Use codecall.search to discover available tools.`);
}

/** The answer for a call an earlier round of the request made, of a tool the caller may no longer call. */
function alreadyMade(toolName: string): CallToolResult {
  return buildErrorResult(
    `Tool "${toolName}" is no longer allowed for this caller. An earlier round of this request made this call, ` +
      `and it may have run, so do not send it again.`,
  );
}

/** What a review or the budgets decided for the call: a refusal, and the approval it waits for. */
interface InvocationDecision {
  refusal?: CodeCallReviewResult;
  pending?: PendingApproval;
}

/** The caller's budgets for one invocation, and the grants a person makes for it in this request. */
interface InvocationBudgets {
  meter: BudgetMeter;
  grantedByPerson: Set<string>;
}

/** The result for the budgets' answer at the call, or undefined when they allow it. */
function refusalOf({ decision, pending }: BudgetVerdict): CodeCallReviewResult | undefined {
  if (decision.decision === 'allow') return undefined;
  const reason = 'reason' in decision ? decision.reason : undefined;
  return reviewResultOf({ status: decision.decision, reason, findings: decision.findings }, pending);
}

/** A refusal of the review, with its result as structured content too. */
function buildReviewResult(result: CodeCallReviewResult): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(result) }],
    structuredContent: result,
    isError: true,
  };
}

/**
 * InvokeTool allows direct tool invocation without running JavaScript code.
 * Returns the same CallToolResult format as a standard MCP tool call.
 *
 * Security Considerations:
 * - Self-reference blocking: Cannot invoke codecall.* tools
 * - Shares the CodeCall access policy with `codecall.execute`, so a tool withheld from
 *   scripts is not reachable by naming it here instead (GHSA-6w3j-82v5-6qrr)
 * - All middleware (auth, PII, rate limiting) applies via normal tool execution
 */
@Tool({
  name: 'codecall.invoke',
  cache: {
    ttl: 0, // No caching - each invocation is unique
    slideWindow: false,
  },
  codecall: {
    enabledInCodeCall: false,
    visibleInListTools: true,
  },
  description: invokeToolDescription,
  inputSchema: invokeToolInputSchema,
})
export default class InvokeTool extends ToolContext {
  /** The review of the call, as it was last asked. */
  private reviewed?: RunReview;

  async execute(input: InvokeToolInput): Promise<InvokeToolOutput> {
    const { tool: toolName } = input;

    const audit = this.tryGet(AuditLoggerService);
    const executionId = audit ? audit.generateExecutionId() : '';

    // Security: Cannot invoke codecall.* tools to prevent recursion attacks
    if (isBlockedSelfReference(toolName)) {
      audit?.logSecuritySelfReference(executionId, toolName);
      return buildErrorResult(
        `Tool "${toolName}" cannot be invoked directly. CodeCall tools are internal and not accessible via codecall.invoke.`,
      );
    }

    // The same policy `codecall.execute` applies, plus the `directCalls` options. Without
    // it this tool is a plain proxy over the whole registry, and every CodeCall restriction
    // an operator configured is bypassed by invoking the tool directly.
    // One message for "denied" and for "no such tool": distinguishing them would turn this
    // tool into an existence oracle for the tools the policy hides from codecall.search.
    // CodeCall acts for the client that called this tool: that call's surface applies to the target.
    const access = { directCall: true, surface: getCallSurface() };
    const config = this.get(CodeCallConfig);
    const decision = checkCodeCallToolAccess<ToolEntry>(this.scope, config, toolName, access);

    // This call is a run of the one-call script it stands for: a person's answers that come with the client's retry
    // are for this call only, once, and a later round of the request gets what the approved call answered
    const call = new CallInRequest(this, requestKeyOf('codecall.invoke', input), this.logger);
    const refuse = (reason: string) => {
      call.release();
      // The real reason is audited server-side even though the response deliberately does not
      // carry it -- the generic message above is what keeps this from being an existence oracle.
      audit?.logSecurityAccessDenied(executionId, toolName, reason);
      return call.carried?.ended ? alreadyMade(toolName) : notAvailable(toolName);
    };
    if (!decision.allowed) return refuse(decision.reason);
    const hiding = await hidingFromCaller(this, decision.entry, input.input);
    if (hiding !== undefined) return refuse(hiding);
    const asksApprovals = this.tryGet(CodeCallApprovalLedgerToken) ?? this.tryGet(CodeCallBudgetStoreToken);
    if (!asksApprovals) call.release();
    const caller = { scope: this.scope, authInfo: this.authInfo, config, access };
    return call.serve(
      () => this.invoke(input, decision, access, call, executionId),
      async (tools) => {
        const refused = await toolNoLongerAllowed(caller, tools);
        if (refused === undefined) return undefined;
        audit?.logSecurityAccessDenied(executionId, refused, 'no longer allowed for the caller of a kept answer');
        return alreadyMade(refused);
      },
    );
  }

  /** Runs the call the policy allowed: its budgets, its review, then its tool. */
  private async invoke(
    { tool: toolName, input: toolInput }: InvokeToolInput,
    decision: CodeCallToolAccess<ToolEntry> & { allowed: true },
    access: { directCall: boolean; surface: string | undefined },
    call: CallInRequest,
    executionId: string,
  ): Promise<InvokeToolOutput> {
    const audit = this.tryGet(AuditLoggerService);
    const config = this.get(CodeCallConfig);
    const { surface } = access;
    const startedAt = Date.now();
    await call.start();
    const callName = callNamesOf(this.scope)(decision.entry);
    const reviewService = this.tryGet(CodeCallReviewService);
    const subject: ApprovalSubject = {
      script: invocationScriptOf(toolName, toolInput),
      tool: { name: callName, inputSchema: decision.entry.getInputJsonSchema?.() ?? null },
    };
    const budgets = this.budgetsFor(toolName, toolInput, decision.entry, reviewService, call);
    const budgetRefusal = budgets && (await this.budgetRefusal(budgets, toolName, toolInput, subject, call));
    if (budgetRefusal) {
      audit?.logSecurityAccessDenied(executionId, toolName, `budget: ${budgetRefusal.status}`);
      return buildReviewResult(budgetRefusal);
    }

    const refusal = reviewService
      ? await this.review(reviewService, toolName, toolInput, decision, surface, subject, call)
      : undefined;
    if (refusal) {
      audit?.logSecurityAccessDenied(executionId, toolName, `review: ${refusal.status}`);
      return buildReviewResult(refusal);
    }

    // Execute through the flow system - returns standard CallToolResult
    // Flow handles: findTool, validation, quota, middleware, execution, error formatting
    // The request names the entry the policy judged, not the caller's spelling of it
    const request = {
      method: 'tools/call' as const,
      params: {
        name: callName,
        arguments: toolInput,
      },
    };

    // Aborted when the client cancels this call: the call of its tool stops with it
    const { signal } = this;
    const hasEffects = decision.entry.metadata.annotations?.readOnlyHint !== true;
    const budgetedCall = budgets?.meter.startCall({ toolName, args: toolInput, callIndex: 0 });
    let enteredTool = false;
    let isGone = false;
    // The caller's surface goes along, so the flow judges the target for that caller as well. Marked as
    // CodeCall's own call, which may reach a tool CodeCall hides from a client's direct tools/call.
    const ctx = asCodeCallDispatch(
      {
        authInfo: this.authInfo,
        surface,
        ...budgetedCall?.dispatch,
        ...(signal && { signal }),
        beforeExecute: async () => {
          if (this.reviewed?.reachedNoTool()) throw new ToolNotFoundError(toolName);
          await budgetedCall?.dispatch.beforeExecute();
          try {
            if (call.approved) call.checkAnswerIsKept();
            // Cancelled, or its request was answered while it waited, and the client's retry makes the call
            const reached = reachedToolOf(toolName, decision.entry, toolInput);
            if (signal?.aborted || !call.reachesTool(reached, hasEffects)) throw requestCancelledError();
          } catch (error: unknown) {
            await budgetedCall?.cancel();
            throw error;
          }
          if (!call.approved) call.release();
          enteredTool = true;
        },
      },
      {
        name: callName,
        isJudged: (found) => isJudgedTool(this.scope, config, decision.entry, found, access),
        logger: this.logger,
      },
    );

    // runFlow returns CallToolResult directly - no transformation needed.
    const result = await this.scope
      .runFlow('tools:call-tool', { request, ctx })
      .catch(async (error: unknown) => {
        if (budgetedCall?.refusal) return undefined;
        const failure = failureOf(error);
        // The tool the policy judged went away meanwhile; an error of the tool itself is its own answer
        isGone = !enteredTool && failure instanceof ToolNotFoundError;
        if (isGone) return undefined;
        if (!passesThroughCallTool(failure)) throw error;
        // The call did not finish: what admitting it took goes back, and its retry is admitted again
        await budgetedCall?.cancel();
        throw error;
      })
      .finally(() => budgetedCall?.end());
    const stoppedAtDispatch = budgetedCall?.refusal && refusalOf(budgetedCall.refusal);
    if (stoppedAtDispatch) {
      audit?.logSecurityAccessDenied(executionId, toolName, `budget: ${stoppedAtDispatch.status}`);
      return buildReviewResult(stoppedAtDispatch);
    }

    if (isGone) {
      audit?.logSecurityAccessDenied(executionId, toolName, 'no longer available when the call reached it');
      return notAvailable(toolName);
    }

    // Flow returns null if tool not found or other pre-execution errors
    if (!result) {
      audit?.logInvoke(executionId, toolName, false, Date.now() - startedAt);
      return notAvailable(toolName);
    }

    // `success` is about the invocation reaching the tool, not about what the tool decided:
    // a tool returning `isError` was still invoked successfully.
    audit?.logInvoke(executionId, toolName, true, Date.now() - startedAt);
    return result;
  }

  /**
   * The server's review of the call, as of the one-call script it stands for: the same rules, reviewers and
   * approvals as `codecall.execute`. A client that can answer is asked once to approve a destructive call.
   */
  private async review(
    reviewService: CodeCallReviewService,
    toolName: string,
    toolInput: Record<string, unknown>,
    judged: CodeCallToolAccess<ToolEntry>,
    surface: string | undefined,
    subject: ApprovalSubject,
    call: CallInRequest,
  ): Promise<CodeCallReviewResult | undefined> {
    const { runId } = call;
    const code = invocationScriptOf(toolName, toolInput);
    const canElicit = clientCanElicit(this.scope, this.tryGetContext());
    const approvedByPerson = new Set<string>();
    return this.askingApproval(approvedByPerson, subject, call, async () => {
      const runReview = await createRunReview(
        reviewService,
        {
          scope: this.scope,
          config: this.get(CodeCallConfig),
          authInfo: this.authInfo,
          judge: () => judged,
          directCall: true,
          directArguments: toolInput,
          approvalService: this.tryGet(ApprovalServiceViewToken),
          canElicit,
          granted: approvedByPerson,
          onApproved: () => (call.approved = true),
          approvalLedger: this.tryGet(CodeCallApprovalLedgerToken),
          runId,
        },
        sha256Hex(code),
      );
      this.reviewed = runReview;
      const refusal = await reviewInvocation(runReview, code, reviewContextOf(this, surface));
      return { refusal, pending: runReview.pendingApproval };
    });
  }

  /** The caller's budgets for the call, with the grants a person makes in this request, or undefined without `budgets`. */
  private budgetsFor(
    toolName: string,
    toolInput: Record<string, unknown>,
    entry: ToolEntry,
    reviewService: CodeCallReviewService | undefined,
    call: CallInRequest,
  ): InvocationBudgets | undefined {
    const store = this.tryGet(CodeCallBudgetStoreToken);
    if (!store) return undefined;
    const grantedByPerson = new Set<string>();
    const approvalService = this.tryGet(ApprovalServiceViewToken);
    const scriptHash = sha256Hex(invocationScriptOf(toolName, toolInput));
    const approval = {
      approvals: approvalsOf(
        { authInfo: this.authInfo, approvalService, granted: grantedByPerson },
        scriptHash,
        reviewService,
      ),
      grantedByPerson,
      onApproved: () => (call.approved = true),
      canApprove: approvalService !== undefined || clientCanElicit(this.scope, this.tryGetContext()),
      toolOf: () => entry.fullName,
      runsFor: async ({ args }: BudgetCall) => !(await isOutOfReach(this.scope, this.authInfo, entry, args ?? {})),
    };
    return { meter: new BudgetMeter(store, budgetCallerOf(this), approval, this.logger), grantedByPerson };
  }

  /** The budgets' answer for the call; a client that can answer is asked once to approve a call over a budget. */
  private budgetRefusal(
    { meter, grantedByPerson }: InvocationBudgets,
    toolName: string,
    toolInput: Record<string, unknown>,
    subject: ApprovalSubject,
    call: CallInRequest,
  ): Promise<CodeCallReviewResult | undefined> {
    return this.askingApproval(grantedByPerson, subject, call, async () => {
      const verdict = await meter.check({ toolName, args: toolInput, callIndex: 0 });
      return { refusal: refusalOf(verdict), pending: verdict.pending };
    });
  }

  /** What `decide` answers, asking a client that can answer to approve each approval it waits for, until a decline. */
  private async askingApproval(
    approvedByPerson: Set<string>,
    subject: ApprovalSubject,
    call: CallInRequest,
    decide: () => Promise<InvocationDecision>,
  ): Promise<CodeCallReviewResult | undefined> {
    const canElicit = clientCanElicit(this.scope, this.tryGetContext());
    let decided = await decide();
    for (let asked = 0; canElicit && asked < MAX_APPROVALS_ASKED; asked++) {
      const { refusal, pending } = decided;
      if (refusal?.status !== 'needs_approval' || !pending) break;
      const question = approvalQuestionOf(refusal.reason, pending, subject);
      if (!question) {
        if (this.tryGet(ApprovalServiceViewToken)) return refusal;
        return { status: 'denied', reason: `${refusal.reason}; ${NOT_SHOWN_REASON}` };
      }
      if (!(await call.mayAsk())) throw keptAnswersLimitError();
      const answer = await untilCancelled(this.signal, () =>
        inApprovalScope(this.tryGetContext(), pending, runScopeOf(call.runId), () =>
          this.elicit(question, approvalAnswerSchema),
        ),
      );
      if (answer.status !== 'accept' || answer.content?.approve !== true) {
        return { status: 'denied', reason: `${refusal.reason}; the person did not approve it` };
      }
      approvedByPerson.add(pending.reference.id);
      decided = await decide();
    }
    return decided.refusal;
  }
}
