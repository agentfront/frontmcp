/**
 * SendElicitationResult System Tool
 *
 * System tool for submitting user responses for pending elicitation requests.
 * Used as a fallback for MCP clients that don't support the standard elicitation protocol.
 *
 * Flow:
 * 1. Tool calls elicit() -> client doesn't support elicitation -> ElicitationFallbackRequired thrown
 * 2. CallToolFlow catches error, stores pending context, returns instructions to LLM
 * 3. LLM asks user for input, then calls this tool with the response
 * 4. This tool takes the pending record, so one answer completes one run, and re-invokes the original tool
 * 5. Each elicit() of that run returns the answer its question got; a question without one is asked the same way
 */

import { internalZ as z } from '@frontmcp/lazy-zod';
import type { CallToolResult } from '@frontmcp/protocol';

import { Tool, ToolContext } from '../common';
import { getCallSurface } from '../context/call-surface';
import { ElicitationNotOwnedError } from '../errors';
import { resultTextOf } from '../errors/mcp-answer';
import { requestTextForLog } from '../logger/request-text';
import { respondedResultOf, toolCallAnswer } from '../transport/mcp-handlers/call-tool-error.utils';
import type { ElicitResult, ElicitStatus } from './elicitation.types';
import { resolveElicitationOwner } from './helpers/fallback.helper';
import { keepAnswer } from './helpers/keep-answer';
import { questionDigest } from './helpers/question-digest';

const inputSchema = {
  elicitId: z.string().describe('The elicitation ID from the pending request'),
  action: z.enum(['accept', 'cancel', 'decline']).describe('User action: accept (submit), cancel, or decline'),
  content: z.unknown().optional().describe('User response content (required for accept action)'),
};

/** Input type for sendElicitationResult tool */
type SendElicitationResultInput = z.infer<z.ZodObject<typeof inputSchema>>;

/**
 * System tool for submitting elicitation results.
 *
 * This tool is automatically registered for clients that don't support
 * the standard MCP elicitation protocol. When a tool calls elicit() and
 * the client doesn't support it, the framework returns instructions to
 * the LLM. The LLM collects user input and calls this tool to continue.
 *
 * @internal This is a system tool, not meant for direct use by developers.
 */
@Tool({
  name: 'sendElicitationResult',
  description:
    'Submit user response for a pending elicitation request. ' +
    'Use this after collecting user input for a tool that requested elicitation. ' +
    'Actions: "accept" (user submitted response), "cancel" (user cancelled), "decline" (user declined to answer).',
  inputSchema,
  // Hidden by default, only shown to clients that don't support elicitation
  visibility: 'hidden',
})
export class SendElicitationResultTool extends ToolContext {
  async execute(input: SendElicitationResultInput): Promise<CallToolResult> {
    const { elicitId, action, content } = input;

    this.logger.info('sendElicitationResult: processing', { elicitId: requestTextForLog(elicitId), action });

    const store = this.scope.elicitationStore;

    // Guard: ensure elicitationStore is available
    if (!store) {
      this.logger.error('sendElicitationResult: scope or elicitationStore not available');
      return {
        content: [
          {
            type: 'text',
            text: 'Error: Elicitation store not available. Server may not be properly configured.',
          },
        ],
        isError: true,
      };
    }

    // Get pending fallback context
    const pending = await store.getPendingFallback(elicitId);
    if (!pending) return this.nothingPending(elicitId);

    // Only the caller whose tool call asked may answer. Anyone else would complete that call with
    // an answer of their choosing (and receive its result), so the record is left for its owner.
    const caller = resolveElicitationOwner(this.tryGetContext());
    if (!pending.owner || pending.owner !== caller) {
      this.logger.warn('sendElicitationResult: refused a result from a caller the elicitation was not asked of', {
        elicitId: requestTextForLog(elicitId),
      });
      throw new ElicitationNotOwnedError(elicitId);
    }

    // Check expiration
    if (Date.now() > pending.expiresAt) {
      await store.deletePendingFallback(elicitId);
      this.logger.warn('sendElicitationResult: elicitation expired', { elicitId: requestTextForLog(elicitId) });
      return {
        content: [
          {
            type: 'text',
            text: `Error: Elicitation request has expired. Please try the original operation again.`,
          },
        ],
        isError: true,
      };
    }

    // Build elicit result
    const elicitResult: ElicitResult<unknown> = {
      status: action as ElicitStatus,
      ...(action === 'accept' && content !== undefined && { content }),
    };

    // Of two answers that arrive together, the one that removes the record is the answer
    if ((await store.deletePendingFallback(elicitId)) === false) return this.nothingPending(elicitId);

    // Store resolved result for re-invocation (pass sessionId for encryption support)
    try {
      await store.setResolvedResult(elicitId, elicitResult, pending.sessionId);
    } catch (error) {
      // The tool did not run, so the question stays open for another try
      await store.setPendingFallback(pending).catch((restoreError) => {
        this.logger.warn('sendElicitationResult: the question could not be kept open', {
          elicitId: requestTextForLog(elicitId),
          restoreError,
        });
      });
      throw error;
    }

    this.logger.info('sendElicitationResult: re-invoking original tool', {
      elicitId: requestTextForLog(elicitId),
      toolName: pending.toolName,
    });

    // Each question of the run takes the answer the person gave to it
    const question = questionDigest(pending.elicitMessage, pending.elicitSchema);
    const answers = [...(pending.answers ?? []), { question, result: elicitResult }];
    this.tryGetContext()?.setElicitAnswers(answers, pending.questionChanges);
    const dropAnswer = keepAnswer(store, elicitId, elicitResult, pending.sessionId);

    try {
      // Re-invoke the original tool using the flow; its elicit() calls read the answers from the async context
      const toolResult = await this.scope.runFlowForOutput('tools:call-tool', {
        request: {
          method: 'tools/call',
          params: {
            name: pending.toolName,
            arguments: pending.toolInput as Record<string, unknown> | undefined,
          },
        },
        // The call context of this call, whose caller is the owner: its auth info as its transport
        // gave it (the tool reads it as `this.auth`), on the surface it was made from. Not the
        // request context object, whose auth info is a getter a call context does not carry over.
        // The first try's idempotency key is kept, not enumerable, as its dispatcher set it.
        ctx: Object.defineProperty(
          {
            authInfo: this.authInfo,
            requestId: this.tryGetContext()?.requestId ?? this.runId,
            surface: getCallSurface(),
            ...(this.signal ? { signal: this.signal } : {}),
          },
          'idempotencyKey',
          { value: pending.idempotencyKey },
        ),
      });

      this.logger.info('sendElicitationResult: original tool completed', {
        elicitId: requestTextForLog(elicitId),
        toolName: pending.toolName,
      });

      // Publish the result to notify any waiting requests (distributed mode)
      // This allows the original request on a different node to receive the result
      await store.publishFallbackResult(elicitId, pending.sessionId, {
        success: true,
        result: toolResult,
        questionId: pending.questionId,
      });

      return toolResult;
    } catch (error) {
      const result = this.failedRunResult(error, pending.toolName);

      // Publish the result to notify any waiting requests (distributed mode)
      await store.publishFallbackResult(elicitId, pending.sessionId, {
        success: false,
        result,
        error: resultTextOf(result),
        questionId: pending.questionId,
      });

      this.logger.error('sendElicitationResult: original tool failed', {
        elicitId: requestTextForLog(elicitId),
        toolName: pending.toolName,
      });

      return result;
    } finally {
      // Also when the result could not be published. An answer that is not deleted now expires
      await dropAnswer().catch((error: unknown) => {
        this.logger.warn('sendElicitationResult: the answer could not be deleted', {
          elicitId: requestTextForLog(elicitId),
          error,
        });
      });
    }
  }

  /** The result for a re-run that failed: what an inline call of the tool answers, a protocol error as a result too. */
  private failedRunResult(error: unknown, toolName: string): CallToolResult {
    const options = { toolName, logger: this.logger };
    const responded = respondedResultOf(error, options);
    if (responded) return responded;
    const answer = toolCallAnswer(error, options);
    if (answer.outcome === 'result') return answer.result;
    // The answer to a question cannot ask the client for more input
    const { message, data } =
      answer.outcome === 'protocol' ? answer.jsonRpc : { message: answer.signal.message, data: undefined };
    return { content: [{ type: 'text', text: message }], isError: true, _meta: { ...data } };
  }

  private nothingPending(elicitId: string): CallToolResult {
    this.logger.warn('sendElicitationResult: no pending elicitation found', { elicitId: requestTextForLog(elicitId) });
    return {
      content: [
        {
          type: 'text',
          text: `Error: No pending elicitation found for ID: ${elicitId}. The request may have expired or already been processed.`,
        },
      ],
      isError: true,
    };
  }
}
