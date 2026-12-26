/**
 * Elicitation Request Flow
 *
 * Flow for initiating an elicitation request to the client.
 * Provides hook points for middleware/plugins to intercept elicitation.
 *
 * @module elicitation/flows/elicitation-request.flow
 */

import { internalZ as z } from '@frontmcp/lazy-zod';
import { randomUUID } from '@frontmcp/utils';

import { Flow, FlowBase, FlowHooksOf, type FlowPlan, type FlowRunOptions } from '../../common';
import { ElicitationStoreNotInitializedError, InvalidInputError } from '../../errors';
import { sessionIdHash } from '../../logger/session-id-hash';
import { DEFAULT_ELICIT_TTL, type ElicitMode } from '../elicitation.types';
import { type PendingElicitRecord } from '../store';

const inputSchema = z.object({
  /** Related request ID from the transport */
  relatedRequestId: z.union([z.string(), z.number()]),
  /** The JSON-RPC id the transport sends the `elicitation/create` request under */
  requestId: z.union([z.string(), z.number()]).optional(),
  /** Session ID for the elicitation */
  sessionId: z.string(),
  /** Message to display to the user */
  message: z.string(),
  /** JSON Schema for the expected response (already converted from Zod) */
  requestedSchema: z.record(z.string(), z.unknown()),
  /** Elicitation options */
  options: z
    .object({
      mode: z.enum(['form', 'url']).optional(),
      ttl: z.number().optional(),
      elicitationId: z.string().optional(),
      url: z.string().optional(),
    })
    .optional(),
});

const outputSchema = z.object({
  /** Generated or provided elicit ID */
  elicitId: z.string(),
  /** Session ID */
  sessionId: z.string(),
  /** Expiration timestamp */
  expiresAt: z.number(),
  /** Elicitation mode */
  mode: z.enum(['form', 'url']),
  /** Request parameters to send to client */
  requestParams: z.record(z.string(), z.unknown()),
  /** The pending record that was stored */
  pendingRecord: z.any() as z.ZodType<PendingElicitRecord>,
});

const stateSchema = z.object({
  relatedRequestId: z.union([z.string(), z.number()]),
  requestId: z.union([z.string(), z.number()]).optional(),
  sessionId: z.string(),
  message: z.string(),
  requestedSchema: z.record(z.string(), z.unknown()),
  mode: z.enum(['form', 'url']).default('form'),
  ttl: z.number().default(DEFAULT_ELICIT_TTL),
  elicitationId: z.string().optional(),
  url: z.string().optional(),
  elicitId: z.string(),
  expiresAt: z.number(),
  pendingRecord: z.any().optional() as z.ZodType<PendingElicitRecord | undefined>,
  requestParams: z.record(z.string(), z.unknown()).optional(),
  output: outputSchema.optional(),
});

const plan = {
  pre: ['parseInput', 'validateRequest'],
  execute: ['generateElicitId', 'storePendingRecord', 'buildRequestParams'],
  finalize: ['finalize'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'elicitation:request': FlowRunOptions<
      ElicitationRequestFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'elicitation:request' as const;
const { Stage } = FlowHooksOf<'elicitation:request'>(name);

/**
 * Flow for preparing an elicitation request.
 *
 * This flow handles the preparation stages of an elicitation:
 * 1. Parse and validate input
 * 2. Validate the request (mode requirements)
 * 3. Generate elicit ID
 * 4. Store pending record
 * 5. Build request parameters
 *
 * The actual sending and waiting for response is handled by the transport
 * adapter after this flow completes.
 */
@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'authorized',
})
export default class ElicitationRequestFlow extends FlowBase<typeof name> {
  logger = this.scopeLogger.child('ElicitationRequestFlow');

  @Stage('parseInput')
  async parseInput() {
    this.logger.verbose('parseInput:start');

    const input = inputSchema.parse(this.rawInput);
    const { mode = 'form', ttl = DEFAULT_ELICIT_TTL, elicitationId, url } = input.options ?? {};

    this.state.set({
      relatedRequestId: input.relatedRequestId,
      ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
      sessionId: input.sessionId,
      message: input.message,
      requestedSchema: input.requestedSchema,
      mode: mode as ElicitMode,
      ttl,
      elicitationId,
      url,
    });

    this.logger.verbose('parseInput:done', { sessionIdHash: sessionIdHash(input.sessionId), mode });
  }

  @Stage('validateRequest')
  async validateRequest() {
    this.logger.verbose('validateRequest:start');

    const { mode, url } = this.state;

    // URL mode requires the url the client opens; its elicitationId is generated when not given
    if (mode === 'url' && !url) {
      throw new InvalidInputError('url is required when mode is "url"');
    }

    this.logger.verbose('validateRequest:done');
  }

  @Stage('generateElicitId')
  async generateElicitId() {
    this.logger.verbose('generateElicitId:start');

    const { elicitationId, ttl } = this.state;

    // Generate elicit ID if not provided or empty (using cryptographically strong UUID)
    const elicitId = elicitationId || `elicit-${randomUUID()}`;
    const expiresAt = Date.now() + (ttl ?? DEFAULT_ELICIT_TTL);

    this.state.set({ elicitId, expiresAt });

    this.logger.verbose('generateElicitId:done', { elicitId });
  }

  @Stage('storePendingRecord')
  async storePendingRecord() {
    this.logger.verbose('storePendingRecord:start');

    const { elicitId, sessionId, message, mode, expiresAt, requestedSchema } = this.state.required;
    const { requestId } = this.state;
    const store = this.scope.elicitationStore;
    if (!store) {
      throw new ElicitationStoreNotInitializedError();
    }

    const pendingRecord: PendingElicitRecord = {
      elicitId,
      sessionId,
      createdAt: Date.now(),
      expiresAt,
      message,
      mode,
      requestedSchema,
      questionId: randomUUID(),
      ...(requestId === undefined ? {} : { requestId }),
    };

    await store.setPending(pendingRecord);
    this.state.set('pendingRecord', pendingRecord);

    this.logger.verbose('storePendingRecord:done', { elicitId, sessionIdHash: sessionIdHash(sessionId) });
  }

  @Stage('buildRequestParams')
  async buildRequestParams() {
    this.logger.verbose('buildRequestParams:start');

    const { mode, message, requestedSchema, elicitId } = this.state.required;

    // Build request params based on mode
    const requestParams: Record<string, unknown> = {
      mode,
      message,
      requestedSchema,
    };

    // URL mode names the page to open and the id that correlates its completion: the caller's or the generated one
    if (mode === 'url') {
      requestParams['elicitationId'] = elicitId;
      requestParams['url'] = this.state.url;
    }

    this.state.set('requestParams', requestParams);

    this.logger.verbose('buildRequestParams:done');
  }

  @Stage('finalize')
  async finalize() {
    this.logger.verbose('finalize:start');

    const { elicitId, sessionId, expiresAt, mode } = this.state.required;
    const { requestParams, pendingRecord } = this.state;

    // Ensure required values from prior stages are present
    if (!requestParams || !pendingRecord) {
      throw new InvalidInputError('finalize: missing requestParams or pendingRecord from prior stages');
    }

    // Set the output using respond() so runFlowForOutput can return it
    this.respond({
      elicitId,
      sessionId,
      expiresAt,
      mode,
      requestParams,
      pendingRecord,
    });

    this.logger.verbose('finalize:done');
  }
}

export { ElicitationRequestFlow };
