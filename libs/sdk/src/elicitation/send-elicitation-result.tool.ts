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
 * 4. This tool stores the resolved result and re-invokes the original tool
 * 5. Original tool's elicit() returns the pre-resolved result immediately
 */

import { internalZ as z } from '@frontmcp/lazy-zod';
import type { CallToolResult } from '@frontmcp/protocol';

import { Tool, ToolContext } from '../common';
import { getCallSurface } from '../context/call-surface';
import { ElicitationNotOwnedError, ErrorHandler } from '../errors';
import { errorTextForLog, textForLog } from '../scope/flows/log-text';
import { toolCallErrorResult } from '../transport/mcp-handlers/call-tool-error.utils';
import type { ElicitResult, ElicitStatus } from './elicitation.types';
import { resolveElicitationOwner } from './helpers/fallback.helper';
import { keepAnswer } from './helpers/keep-answer';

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
  hideFromDiscovery: true,
})
export class SendElicitationResultTool extends ToolContext {
  async execute(input: SendElicitationResultInput): Promise<CallToolResult> {
    const { elicitId, action, content } = input;

    this.logger.info('sendElicitationResult: processing', { elicitId: textForLog(elicitId), action });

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
    if (!pending) {
      this.logger.warn('sendElicitationResult: no pending elicitation found', { elicitId: textForLog(elicitId) });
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

    // Only the caller whose tool call asked may answer. Anyone else would complete that call with
    // an answer of their choosing (and receive its result), so the record is left for its owner.
    const caller = resolveElicitationOwner(this.tryGetContext());
    if (!pending.owner || pending.owner !== caller) {
      this.logger.warn('sendElicitationResult: refused a result from a caller the elicitation was not asked of', {
        elicitId: textForLog(elicitId),
      });
      throw new ElicitationNotOwnedError(elicitId);
    }

    // Check expiration
    if (Date.now() > pending.expiresAt) {
      await store.deletePendingFallback(elicitId);
      this.logger.warn('sendElicitationResult: elicitation expired', { elicitId: textForLog(elicitId) });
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

    // Store resolved result for re-invocation (pass sessionId for encryption support)
    await store.setResolvedResult(elicitId, elicitResult, pending.sessionId);

    // Clean up pending fallback
    await store.deletePendingFallback(elicitId);

    this.logger.info('sendElicitationResult: re-invoking original tool', {
      elicitId: textForLog(elicitId),
      toolName: pending.toolName,
    });

    // Inject pre-resolved result into context for re-invocation
    const ctx = this.tryGetContext();
    if (ctx) {
      ctx.setPreResolvedElicitResult(elicitResult);
    }
    const dropAnswer = keepAnswer(store, elicitId, elicitResult, pending.sessionId);

    try {
      // Re-invoke the original tool using the flow
      // The pre-resolved result is in the async context, so the tool's elicit()
      // will return it immediately instead of throwing ElicitationFallbackRequired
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
        elicitId: textForLog(elicitId),
        toolName: pending.toolName,
      });

      // Publish the result to notify any waiting requests (distributed mode)
      // This allows the original request on a different node to receive the result
      await store.publishFallbackResult(elicitId, pending.sessionId, {
        success: true,
        result: toolResult,
      });

      return toolResult;
    } catch (error) {
      const errorMessage = this.failureTextOf(error, pending.toolName);

      // Publish the error to notify any waiting requests (distributed mode)
      await store.publishFallbackResult(elicitId, pending.sessionId, {
        success: false,
        error: errorMessage,
      });

      this.logger.error('sendElicitationResult: original tool failed', {
        elicitId: textForLog(elicitId),
        toolName: pending.toolName,
      });

      return {
        content: [
          {
            type: 'text',
            text: `Error re-invoking ${pending.toolName}: ${errorMessage}`,
          },
        ],
        isError: true,
      };
    } finally {
      // Also when the result could not be published. An answer that is not deleted now expires
      await dropAnswer().catch((error: unknown) => {
        this.logger.warn('sendElicitationResult: the answer could not be deleted', {
          elicitId: textForLog(elicitId),
          error: errorTextForLog(error),
        });
      });
    }
  }

  /** What an inline call of the tool says about this error: an internal one is its error id only in production. */
  private failureTextOf(error: unknown, toolName: string): string {
    try {
      const errorHandler = new ErrorHandler({ logger: this.logger });
      const { content } = toolCallErrorResult(error, { errorHandler, toolName, logger: this.logger });
      return content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
    } catch (protocolError) {
      return protocolError instanceof Error ? protocolError.message : String(protocolError);
    }
  }
}
