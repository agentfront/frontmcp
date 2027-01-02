/**
 * Elicitation Types - MCP Elicitation Support
 *
 * Types for requesting interactive user input from MCP clients during
 * tool or agent execution.
 */

import { type ZodType } from '@frontmcp/lazy-zod';

import { type Infer } from '../types/zod.types';

/**
 * Default timeout for elicitation requests (5 minutes).
 */
export const DEFAULT_ELICIT_TTL = 300000;

/**
 * Possible statuses for an elicitation result.
 *
 * - `accept`: User submitted/accepted the elicitation (MCP SDK calls this 'accept')
 * - `cancel`: User cancelled the elicitation
 * - `decline`: User declined to provide information
 */
export type ElicitStatus = 'accept' | 'cancel' | 'decline';

/**
 * Result of an elicitation request.
 *
 * @template T - The type of the content when status is 'accept'
 */
export interface ElicitResult<T = unknown> {
  /**
   * The user's action in response to the elicitation.
   * Valid values: 'accept' | 'cancel' | 'decline' (see ElicitStatus)
   */
  status: ElicitStatus;

  /**
   * The validated content from the user's response.
   * Only present when status is 'accept'.
   */
  content?: T;
}

/**
 * Elicitation mode.
 *
 * - `form`: Display a form to collect structured input (most common)
 * - `url`: Redirect user to a URL for out-of-band interaction (OAuth, payments)
 */
export type ElicitMode = 'form' | 'url';

/**
 * Options for elicitation requests.
 */
export interface ElicitOptions {
  /**
   * The elicitation mode.
   * @default 'form'
   */
  mode?: ElicitMode;

  /**
   * Timeout in milliseconds before the elicitation request times out.
   * On timeout, an ElicitationTimeoutError is thrown to kill execution.
   * @default 300000 (5 minutes)
   */
  ttl?: number;

  /**
   * Unique identifier for URL-mode elicitation, which correlates its completion.
   * Generated when a URL-mode elicitation leaves it out or empty.
   */
  elicitationId?: string;

  /**
   * The URL the client opens for a URL-mode elicitation (the page that completes the interaction).
   * Required for URL mode.
   */
  url?: string;

  /**
   * Keep the question for the caller after this call stops waiting (`elicitation.persistent`): a person answers it in
   * the inbox, not the client, and the answer reaches this call, or the next call of the same caller that asks `key`.
   * `ttl` is how long this call waits; `persist.ttlMs` how long the question and its answer are kept (longer).
   */
  persist?: PersistOptions;
}

/** `ElicitOptions.persist`. */
export interface PersistOptions {
  /** Names the question among the caller's: asking a key that is waiting asks the same question. */
  key: string;
  /** How long the question, and an answer no call took yet, are kept, in ms. @default elicitation.persistent.ttlMs */
  ttlMs?: number;
}

/**
 * Typed elicitation result that preserves the schema type.
 *
 * @template T - Zod schema type
 */
export type TypedElicitResult<T extends ZodType> = ElicitResult<Infer<T>>;

/**
 * MCP SDK elicitation result format.
 *
 * This represents the raw format from MCP SDK where `action` is used instead of `status`.
 * Used in transport layer when handling responses from the client.
 */
export interface McpElicitResult {
  /** The user's action (MCP SDK uses 'action' instead of 'status') */
  action: ElicitStatus;

  /** The content from the user's response (only present when action is 'accept') */
  content?: unknown;
}

/**
 * Internal pending elicit tracking structure.
 * Used by transport adapters to manage pending elicitation requests.
 */
export interface PendingElicit<T = unknown> {
  /** Unique identifier for this elicit request */
  elicitId: string;

  /** The JSON-RPC id of the `elicitation/create` request: only a client response under this id answers it */
  requestId: string | number;

  /** The JSON-RPC id of the client's request that asked, on whose stream the question went out */
  relatedRequestId?: string | number;

  /** Handle for the timeout timer */
  timeoutHandle: ReturnType<typeof setTimeout>;

  /** Resolve function to complete the elicit promise */
  resolve: (result: ElicitResult<T>) => void;

  /** Reject function to fail the elicit promise */
  reject: (err: unknown) => void;
}

/**
 * Pending elicitation fallback record.
 *
 * Stores context needed to re-invoke the tool when the result arrives
 * via the sendElicitationResult tool. Used for clients that don't support
 * the standard MCP elicitation protocol.
 */
export interface PendingElicitFallback {
  /** Unique identifier for this elicit request */
  elicitId: string;

  /** Tells the question from another one under the same elicitId: the waiting call takes the outcome of its own only */
  questionId?: string;

  /** Session ID that initiated the elicitation */
  sessionId: string;

  /**
   * The only caller whose `sendElicitationResult` is accepted: `session:<id>` for the session the
   * server verified, else `caller:` and the signed-in principal (see `resolveElicitationOwner`). A record without one
   * (written before the field existed) accepts no result.
   */
  owner?: string;

  /** Name of the tool that requested elicitation */
  toolName: string;

  /** Original input arguments passed to the tool */
  toolInput: unknown;

  /** The call's idempotency key, which the re-run keeps (see `ToolContext.idempotencyKey`) */
  idempotencyKey?: string;

  /** The answers the call's earlier questions got, which its next run gives them again */
  answers?: readonly ElicitAnswer[];

  /** How often the call asked another question than the one that was answered */
  questionChanges?: number;

  /** Message displayed to the user */
  elicitMessage: string;

  /** JSON Schema for the expected response */
  elicitSchema: Record<string, unknown>;

  /** Timestamp when the elicitation was created */
  createdAt: number;

  /** Absolute timestamp when the elicitation expires */
  expiresAt: number;
}

/** The answer a person gave to one question of a call, kept for the call's next run. */
export interface ElicitAnswer {
  /** The digest of the question's message and schema (`questionDigest`). */
  question: string;
  result: ElicitResult<unknown>;
}

/**
 * Pre-resolved elicit result for fallback continuation.
 *
 * Stored when sendElicitationResult is called, and retrieved when
 * the tool is re-invoked to provide the elicit result immediately.
 */
export interface ResolvedElicitResult {
  /** Unique identifier for this elicit request */
  elicitId: string;

  /** The elicitation result from the user */
  result: ElicitResult<unknown>;

  /** Timestamp when the result was resolved */
  resolvedAt: number;
}

// ============================================
// Waiting Fallback Types
// ============================================

/**
 * Result of fallback execution from sendElicitationResult.
 *
 * Published via pub/sub to notify the original waiting request
 * when the tool re-invocation completes.
 */
export interface FallbackExecutionResult {
  /** Whether the tool execution succeeded */
  success: boolean;

  /** The tool result (MCP CallToolResult): when success is false, the `isError` result the client gets */
  result?: unknown;

  /** The text of that `isError` result when success is false */
  error?: string;

  /** The question that was answered, as its pending record names it */
  questionId?: string;
}

/**
 * Callback type for fallback result subscriptions.
 */
export type FallbackResultCallback = (result: FallbackExecutionResult) => void;

/**
 * Default timeout for waiting fallback requests (5 minutes).
 * Should match DEFAULT_ELICIT_TTL.
 */
export const DEFAULT_FALLBACK_WAIT_TTL = 300000;
