/**
 * Elicitation Result Flow
 *
 * Flow for handling incoming elicitation results from the client.
 * Provides hook points for middleware/plugins to intercept result processing.
 *
 * @module elicitation/flows/elicitation-result.flow
 */

import { internalZ as z } from '@frontmcp/lazy-zod';

import { Flow, FlowBase, FlowHooksOf, type FlowPlan, type FlowRunOptions } from '../../common';
import { ElicitationStoreNotInitializedError, InvalidInputError } from '../../errors';
import { MAX_REPORTED_VALIDATION_ISSUES } from '../../errors/mcp.error';
import { sessionIdHash } from '../../logger/session-id-hash';
import type { ElicitResult, ElicitStatus } from '../elicitation.types';
import { validateElicitationContent } from '../helpers';
import type { PendingElicitRecord } from '../store';

const inputSchema = z.object({
  /** Session ID for the elicitation */
  sessionId: z.string(),
  /** The JSON-RPC id of the client's response: when given, it answers only the pending request of that id */
  requestId: z.union([z.string(), z.number()]).optional(),
  /** The elicitation the answer is for: when given, it is checked against that elicitation's record only */
  elicitId: z.string().optional(),
  /** The question the answer is for: when given, it does not answer another one asked under the same elicitId */
  questionId: z.string().optional(),
  /** The result from the client */
  result: z.object({
    action: z.enum(['accept', 'cancel', 'decline']),
    content: z.unknown().optional(),
  }),
});

const outputSchema = z.object({
  /** Whether the result was handled */
  handled: z.boolean(),
  /** The elicit ID (if pending was found) */
  elicitId: z.string().optional(),
  /** The processed result */
  result: z.any().optional() as z.ZodType<ElicitResult | undefined>,
});

const stateSchema = z.object({
  sessionId: z.string(),
  requestId: z.union([z.string(), z.number()]).optional(),
  elicitId: z.string().optional(),
  questionId: z.string().optional(),
  action: z.enum(['accept', 'cancel', 'decline']),
  content: z.unknown().optional(),
  pendingRecord: z.any().optional() as z.ZodType<PendingElicitRecord | undefined>,
  elicitResult: z.any().optional() as z.ZodType<ElicitResult | undefined>,
  handled: z.boolean().default(false),
  output: outputSchema.optional(),
});

const plan = {
  pre: ['parseInput'],
  execute: ['lookupPending', 'validateContent', 'buildResult', 'publishResult'],
  finalize: ['finalize'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'elicitation:result': FlowRunOptions<
      ElicitationResultFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'elicitation:result' as const;
const { Stage } = FlowHooksOf<'elicitation:result'>(name);

/**
 * Flow for handling elicitation results.
 *
 * This flow handles the processing of elicitation results:
 * 1. Parse and validate input
 * 2. Lookup pending record by session ID or elicitation (and the response's JSON-RPC id, when given)
 * 3. Build the result object
 * 4. Publish result via store (for distributed routing)
 *
 * The local handling (clearing timeouts, resolving promises) is still
 * done by the transport adapter for performance.
 */
@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'authorized',
})
export default class ElicitationResultFlow extends FlowBase<typeof name> {
  logger = this.scopeLogger.child('ElicitationResultFlow');

  @Stage('parseInput')
  async parseInput() {
    this.logger.verbose('parseInput:start');

    const input = inputSchema.parse(this.rawInput);

    this.state.set({
      sessionId: input.sessionId,
      ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
      ...(input.elicitId === undefined ? {} : { elicitId: input.elicitId }),
      ...(input.questionId === undefined ? {} : { questionId: input.questionId }),
      action: input.result.action,
      content: input.result.content,
    });

    this.logger.verbose('parseInput:done', {
      sessionIdHash: sessionIdHash(input.sessionId),
      action: input.result.action,
    });
  }

  @Stage('lookupPending')
  async lookupPending() {
    this.logger.verbose('lookupPending:start');

    const { sessionId } = this.state.required;
    const store = this.scope.elicitationStore;
    if (!store) {
      throw new ElicitationStoreNotInitializedError();
    }

    const { requestId, elicitId, questionId } = this.state;
    const found = await store.getPending(sessionId, elicitId);
    // A response under another id answers another request, not the pending one
    const isAnswered =
      (requestId === undefined || found?.requestId === requestId) &&
      (questionId === undefined || found?.questionId === questionId);
    const pendingRecord = found && isAnswered ? found : undefined;
    this.state.set('pendingRecord', pendingRecord);

    if (!pendingRecord) {
      this.logger.verbose('lookupPending:notFound', { sessionIdHash: sessionIdHash(sessionId) });
    } else {
      this.logger.verbose('lookupPending:found', {
        sessionIdHash: sessionIdHash(sessionId),
        elicitId: pendingRecord.elicitId,
      });
    }
  }

  @Stage('validateContent')
  async validateContent() {
    this.logger.verbose('validateContent:start');

    const { action, content, pendingRecord } = this.state;

    // Skip validation for cancel/decline actions (no content expected)
    if (action !== 'accept') {
      this.logger.verbose('validateContent:skip (non-accept action)', { action });
      return;
    }

    // Skip if no pending record found (will be handled as "not found" later)
    if (!pendingRecord) {
      this.logger.verbose('validateContent:skip (no pending record)');
      return;
    }

    // A URL-mode answer carries no content: what the user did reaches the server through the page
    if (pendingRecord.mode === 'url') {
      this.logger.verbose('validateContent:skip (url mode)');
      return;
    }

    // Skip if no schema stored (backward compatibility with older records)
    if (!pendingRecord.requestedSchema) {
      this.logger.verbose('validateContent:skip (no schema stored)');
      return;
    }

    // A form with no root fields may be accepted with no content: it is checked as `{}`, so composed fields still count
    const acceptedWithoutContent = content === undefined && hasNoFields(pendingRecord.requestedSchema);
    const validationResult = validateElicitationContent(
      acceptedWithoutContent ? {} : content,
      pendingRecord.requestedSchema,
    );

    if (!validationResult.success) {
      this.logger.warn('validateContent:failed', {
        sessionIdHash: sessionIdHash(pendingRecord.sessionId),
        elicitId: pendingRecord.elicitId,
        errors: validationResult.errors?.slice(0, MAX_REPORTED_VALIDATION_ISSUES),
      });

      // Throw same error as tool input validation so LLM can recognize and retry
      throw new InvalidInputError('Invalid elicitation result content', validationResult.errors);
    }

    this.logger.verbose('validateContent:done');
  }

  @Stage('buildResult')
  async buildResult() {
    this.logger.verbose('buildResult:start');

    const { action } = this.state.required;
    const { content, pendingRecord } = this.state;
    // A URL-mode answer carries no content, whatever the client sent
    const keepsContent = action === 'accept' && content !== undefined && pendingRecord?.mode !== 'url';

    // Map action directly to status (same names)
    const elicitResult: ElicitResult = {
      status: action as ElicitStatus,
      ...(keepsContent && { content }),
    };

    this.state.set('elicitResult', elicitResult);

    this.logger.verbose('buildResult:done', { status: elicitResult.status });
  }

  @Stage('publishResult')
  async publishResult() {
    this.logger.verbose('publishResult:start');

    const { pendingRecord, elicitResult } = this.state;
    // sessionId is set in parseInput and is required by stateSchema
    const { sessionId } = this.state.required;
    const store = this.scope.elicitationStore;

    if (!pendingRecord || !elicitResult || !store) {
      this.state.set('handled', false);
      this.logger.verbose('publishResult:skip (no pending or no result)');
      return;
    }

    try {
      await store.publishResult(pendingRecord.elicitId, sessionId, elicitResult, pendingRecord.questionId);
      this.state.set('handled', true);
      this.logger.verbose('publishResult:done', {
        elicitId: pendingRecord.elicitId,
        sessionId: sessionId.slice(0, 20),
      });
    } catch (error) {
      this.logger.warn('publishResult:failed', {
        elicitId: pendingRecord.elicitId,
        error: (error as Error).message,
      });
      this.state.set('handled', false);
    }
  }

  @Stage('finalize')
  async finalize() {
    this.logger.verbose('finalize:start');

    const { handled, pendingRecord, elicitResult } = this.state;

    const output = { handled: handled ?? false, elicitId: pendingRecord?.elicitId, result: elicitResult };
    this.state.set('output', output);
    // respond() is what runFlow returns; the state alone never reached the adapters
    this.respond(output);

    this.logger.verbose('finalize:done', { handled });
  }
}

export { ElicitationResultFlow };

/** Keys a form's JSON Schema may carry and still ask for nothing; any other key (allOf, $ref, ...) may add fields. */
const NO_FIELD_SCHEMA_KEYS = new Set([
  'type',
  'title',
  'description',
  '$schema',
  'additionalProperties',
  'properties',
  'required',
]);

/** Whether a form's JSON Schema asks for nothing: no properties, nothing required, and nothing composed. */
function hasNoFields(schema: Record<string, unknown>): boolean {
  if (Object.keys(schema).some((key) => !NO_FIELD_SCHEMA_KEYS.has(key))) return false;
  const properties = schema['properties'];
  const required = schema['required'];
  const noProperties =
    properties === undefined ||
    (typeof properties === 'object' && properties !== null && Object.keys(properties).length === 0);
  return noProperties && (!Array.isArray(required) || required.length === 0);
}
