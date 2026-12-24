/**
 * Elicit Helper
 *
 * Extracted helper function for performing elicitation from context classes.
 * This removes duplication between ToolContext and AgentContext.
 *
 * @module elicitation/helpers/elicit.helper
 */

import { type ZodType } from '@frontmcp/lazy-zod';
import { randomUUID } from '@frontmcp/utils';

import { type FrontMcpLogger } from '../../common/interfaces/logger.interface';
import { type FrontMcpContext } from '../../context';
import {
  ElicitationDisabledError,
  ElicitationFallbackRequired,
  ElicitationNotSupportedError,
  InvalidInputError,
} from '../../errors';
import { supportsElicitation, type ClientCapabilities } from '../../notification';
import type { EntrySchema, InferEntrySchema } from '../../schema/entry-schema.types';
import { DEFAULT_ELICIT_TTL, type ElicitOptions, type ElicitResult } from '../elicitation.types';
import { type PersistentQuestions } from '../questions/question-scope.helper';
import { checkedElicitAnswer } from './checked-elicit-answer';
import { checkQuestionChanges } from './question-changes';
import { questionDigest } from './question-digest';

/**
 * Transport interface for elicitation.
 * Matches the shape exposed by FrontMcpContext.
 */
export interface ElicitTransport {
  elicit<S extends ZodType>(
    message: string,
    requestedSchema: S,
    options?: ElicitOptions,
  ): Promise<ElicitResult<S extends ZodType<infer O> ? O : unknown>>;
}

/**
 * Dependencies required by the elicit helper.
 */
export interface ElicitHelperDeps {
  /** Session ID for the current request */
  sessionId: string | undefined;

  /** Function to get client capabilities for the session */
  getClientCapabilities: (sessionId: string) => ClientCapabilities | undefined;

  /** Function to get the FrontMcpContext (may be unavailable) */
  tryGetContext: () => FrontMcpContext | undefined;

  /** Entry name for fallback context (tool name or agent name) */
  entryName: string;

  /** Entry input for fallback context (tool input or agent input) */
  entryInput: unknown;

  /**
   * Whether elicitation is enabled in a server configuration.
   * When false, calls to elicit() will throw ElicitationDisabledError.
   * @default false
   */
  elicitationEnabled?: boolean;

  /** The scope's persistent questions (`elicitation.persistent`), with their default TTL. */
  questions?: Pick<PersistentQuestions, 'store' | 'ttlMs' | 'sessionEndCheck'>;

  /** Aborts when the call stops; a persistent question then stops waiting. */
  signal?: AbortSignal;

  /** Where a question that changes between the runs of a call is warned of. */
  logger?: FrontMcpLogger;

  /**
   * The key a 2026-07-28 client answers this question under, for a question asked on some runs of the call only.
   * Default: its place among the call's questions.
   */
  inputKey?: string;
}

/**
 * Perform an elicitation request.
 *
 * This helper encapsulates the common elicitation logic shared between
 * ToolContext and AgentContext.
 *
 * @param deps - Dependencies for the elicitation
 * @param message - Message to display to the user
 * @param requestedSchema - Zod schema for the expected response
 * @param options - Elicitation options (mode, ttl, elicitationId)
 * @returns The elicitation result
 *
 * @throws {ElicitationDisabledError} If elicitation is disabled in server configuration
 * @throws {ElicitationNotSupportedError} If no session is available
 * @throws {ElicitationNotSupportedError} If transport is not available
 * @throws {ElicitationFallbackRequired} If client doesn't support elicitation (caught by flow)
 * @throws {ElicitationQuestionChangedError} If the question changed on too many runs of the call
 */
/**
 * A schema an elicitation form takes (#1841): a Zod schema or raw shape, any Standard Schema (Valibot, ArkType, ...), a
 * TypeBox schema or a plain JSON Schema object, describing a flat object.
 */
export type ElicitFormSchema = ZodType | EntrySchema;

/** The content an accepted answer to a form of this schema gives. */
export type ElicitContentOf<S> = S extends ZodType<infer O> ? O : InferEntrySchema<S>;

export async function performElicit<S extends ElicitFormSchema>(
  deps: ElicitHelperDeps,
  message: string,
  requestedSchema: S,
  options?: ElicitOptions,
): Promise<ElicitResult<ElicitContentOf<S>>> {
  type Result = ElicitResult<ElicitContentOf<S>>;
  const { sessionId, getClientCapabilities, tryGetContext, entryName, entryInput, elicitationEnabled } = deps;

  // 0. Check if elicitation is enabled in server configuration
  // elicitationEnabled must be explicitly set to true (default is false)
  if (elicitationEnabled !== true) {
    throw new ElicitationDisabledError();
  }

  // Loaded with the first question, so a server that never asks one does not load it
  const { elicitFormSchemaOf, elicitRequestedSchemaOf } = await import('../../schema/entry-schema.js');
  const zodSchema = elicitFormSchemaOf(requestedSchema);

  if (options?.persist) {
    const { elicitPersistent } = await import('../questions/ask-question.js');
    return (await elicitPersistent(deps, message, zodSchema, { ...options, persist: options.persist })) as Result;
  }

  // A URL-mode question names the page that answers it, and the id that correlates its completion
  if (options?.mode === 'url' && !options.url) {
    throw new InvalidInputError('url is required when mode is "url"');
  }
  const elicitOptions =
    options?.mode === 'url' ? { ...options, elicitationId: options.elicitationId || generateElicitationId() } : options;

  const ctx = tryGetContext();

  // 1. Multi Round-Trip Requests (protocol 2026-07-28).
  //
  // This revision removed the server→client request direction entirely, so the
  // inline round trip below cannot happen. The exchange either hands back an
  // answer the client already supplied, or throws `InputRequiredSignal` so the
  // dispatcher can return an `InputRequiredResult` and let the client retry.
  //
  // Checked BEFORE the session guard: 2026-07-28 has no protocol-level
  // sessions, so `sessionId` is not meaningful on that path.
  const mrtr = ctx?.getMrtrExchange?.();
  // An unversioned call the server served as 2026-07-28 (the Worker default) comes from a client
  // that never declared the revision, typically a 2025-03-26 one. Without the capability it gets
  // what a legacy client gets: there is no session to hold a fallback, and the fallback tool is not
  // listed under this revision, so it is refused up front rather than with a 2026-only `-32021`.
  if (mrtr && mrtr.clientDeclaredRevision === false && mrtr.supportsElicitation?.(options?.mode ?? 'form') !== true) {
    throw new ElicitationNotSupportedError(
      'This client does not support elicitation: it declared no elicitation capability, and without a ' +
        'session the elicitation fallback has no one to answer it',
    );
  }
  if (mrtr) {
    const answer = mrtr.resolveElicitation(
      {
        message,
        requestedSchema: elicitRequestedSchemaOf(zodSchema),
        ...(elicitOptions?.mode ? { mode: elicitOptions.mode } : {}),
        ...(elicitOptions?.url ? { url: elicitOptions.url } : {}),
        ...(elicitOptions?.elicitationId ? { elicitationId: elicitOptions.elicitationId } : {}),
      },
      deps.inputKey,
      (changes) => checkQuestionChanges(changes, entryName, deps.logger),
    );
    return (await checkedElicitAnswer(answer, zodSchema, elicitOptions)) as Result;
  }

  // 2. Validate session
  if (!sessionId) {
    throw new ElicitationNotSupportedError('No session available for elicitation');
  }

  // 3. The answer `sendElicitationResult` ran the call again with, when the person was asked this question
  const answered = ctx?.takeElicitAnswer?.(() => questionDigest(message, elicitRequestedSchemaOf(zodSchema)));
  if (answered) return (await checkedElicitAnswer(answered, zodSchema, elicitOptions)) as Result;

  // 4. Check client capabilities
  const capabilities = getClientCapabilities(sessionId);
  const mode = options?.mode ?? 'form';

  if (!supportsElicitation(capabilities, mode)) {
    const progress = ctx?.elicitProgress?.();
    if (progress?.isAnother) checkQuestionChanges(progress.questionChanges, entryName, deps.logger);

    // 5. Fallback: throw error with context for re-invocation
    // This triggers the fallback flow handled by CallToolFlow/CallAgentFlow
    const elicitId = elicitOptions?.elicitationId || generateElicitationId();
    const ttl = elicitOptions?.ttl ?? DEFAULT_ELICIT_TTL;

    // The form's JSON Schema for the fallback response
    const jsonSchema = elicitRequestedSchemaOf(zodSchema);

    throw new ElicitationFallbackRequired(elicitId, message, jsonSchema, entryName, entryInput, ttl);
  }

  // 5. Get transport from context
  const transport = ctx?.transport;
  if (!transport) {
    throw new ElicitationNotSupportedError('Transport not available for elicitation');
  }

  // 6. Send elicit request (timeout throws ElicitationTimeoutError); the transport checks the answer
  // Inside the request's turn: the transport's elicitation flows read the request context
  return (await transport.elicit(message, zodSchema, elicitOptions)) as Result;
}

/**
 * Generate a unique elicitation ID using cryptographically strong UUID.
 *
 * @returns A unique elicitation ID
 */
export function generateElicitationId(): string {
  return `elicit-${randomUUID()}`;
}
