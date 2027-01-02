/**
 * Elicitation Fallback Helpers
 *
 * Handles fallback logic when clients don't support native MCP elicitation.
 * Used by CallToolFlow to choose between waiting and fire-and-forget patterns.
 *
 * @module elicitation/helpers/fallback.helper
 */

import { type AuthInfo, type CallToolResult } from '@frontmcp/protocol';

import { principalScopeIdentity } from '../../auth/session-scope-identity';
import { type FrontMcpLogger } from '../../common';
import {
  ElicitationStoreNotInitializedError,
  ElicitationSubscriptionError,
  type ElicitationFallbackRequired,
} from '../../errors';
import { requestConnectionOf } from '../../notification/request-connection';
import { type Scope } from '../../scope';
import { STATELESS_SESSION_ID } from '../../transport/transport.types';
import { DEFAULT_FALLBACK_WAIT_TTL, type FallbackExecutionResult } from '../elicitation.types';

/**
 * Create a typed error result for tool responses.
 */
function createErrorResult(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/**
 * Dependencies required by fallback handler functions.
 */
export interface FallbackHandlerDeps {
  /** The scope instance with notification service and elicitation store */
  scope: Scope;
  /** Session ID for the current request */
  sessionId: string;
  /** Auth info of the current request: the question goes to the connection it came on, not to another one's client */
  authInfo?: object;
  /** Logger for diagnostic output */
  logger: FrontMcpLogger;
}

/**
 * The caller a pending elicitation fallback belongs to: the only one whose `sendElicitationResult`
 * is accepted.
 *
 * The session the server verified for the request (`authInfo.sessionId` from the transport,
 * `authInfo.extra.sessionId` from session verification, the same rule CONTEXT providers are cached
 * by), else the signed-in principal with its issuer and tenant (`principalScopeIdentity`) behind
 * `caller:`, which no `principal:<clientId>` owner recorded before callers had their issuer starts
 * with. Never the session id a request merely carries: under MCP 2026-07-28 that is whatever
 * `mcp-session-id` the caller sent, and the stateless transport gives every caller the same
 * `__stateless__` id.
 *
 * @param requestContext - The request's `FrontMcpContext` (only its verified auth info is read)
 * @returns `session:<id>` or `caller:<principal's identity>`; undefined for an anonymous caller
 *   without a verified session, whom no later request can be tied to
 */
export function resolveElicitationOwner(
  requestContext: { readonly authInfo?: Partial<AuthInfo> } | undefined,
): string | undefined {
  const authInfo = requestContext?.authInfo;
  // The first usable id: a stateless transport's `__stateless__` must not hide a session that
  // session verification recorded in `extra.sessionId`.
  const session = [authInfo?.sessionId, authInfo?.extra?.['sessionId']].find(
    (candidate): candidate is string =>
      typeof candidate === 'string' && candidate.length > 0 && candidate !== STATELESS_SESSION_ID,
  );
  if (session !== undefined) {
    return `session:${session}`;
  }

  const principal = principalScopeIdentity(authInfo);
  return principal === undefined ? undefined : `caller:${principal}`;
}

/**
 * Check if notifications can be delivered to this session.
 *
 * Returns true if the client is registered with at least one defined capability,
 * indicating it's a full MCP client that can process notifications.
 * Clients with empty capabilities (e.g., `{}`) or all-undefined values are
 * assumed to be minimal clients that cannot process notification-based flows.
 *
 * @param scope - The scope with notification service
 * @param sessionId - The session to check
 * @param authInfo - The auth info of the request that asks: its own connection has to be there still
 * @returns true if notifications can be delivered
 */
export function canDeliverNotifications(scope: Scope, sessionId: string, authInfo?: object): boolean {
  const capabilities = scope.notifications.getClientCapabilities(sessionId, authInfo);
  // Check if capabilities exist AND have at least one DEFINED property value
  // Empty capabilities ({}) or all-undefined values indicates a minimal client
  if (!capabilities) return false;
  return Object.values(capabilities).some((v) => v !== undefined);
}

/**
 * Send a fallback notification to inform the LLM about elicitation requirements.
 *
 * This notification tells the LLM to call the `sendElicitationResult` tool
 * with the collected user input.
 *
 * @param deps - Dependencies including scope, sessionId, and logger
 * @param error - The ElicitationFallbackRequired error with elicitation details
 */
export function sendFallbackNotification(deps: FallbackHandlerDeps, error: ElicitationFallbackRequired): void {
  const { scope, sessionId, authInfo, logger } = deps;

  const notificationData = {
    type: 'elicitation_fallback',
    elicitId: error.elicitId,
    message: error.elicitMessage,
    schema: error.schema,
    instructions: `Call sendElicitationResult tool with elicitId: "${error.elicitId}"`,
  };

  scope.notifications.sendNotificationToSession(
    sessionId,
    'notifications/message',
    { level: 'info', data: notificationData, logger: 'elicitation' },
    requestConnectionOf(authInfo),
  );

  logger.verbose('sendFallbackNotification: sent notification', {
    elicitId: error.elicitId,
    sessionId: sessionId.slice(0, 20),
  });
}

/**
 * Handle elicitation fallback using the waiting pattern.
 *
 * For streamable-http with notification support:
 * 1. Send notification with fallback instructions BEFORE waiting
 * 2. Subscribe to pub/sub channel for the result
 * 3. Wait for result with timeout; a question answered in time is waited on for as long again, while the tool runs or
 *    asks its next question
 * 4. Return the actual tool result (not fallback instructions)
 *
 * @param deps - Dependencies including scope, sessionId, and logger
 * @param error - The ElicitationFallbackRequired error with elicitation details
 * @param questionId - The question, as its pending record names it: the outcome of another one is left out
 * @returns Promise that resolves with the tool result when sendElicitationResult is called
 */
export async function handleWaitingFallback(
  deps: FallbackHandlerDeps,
  error: ElicitationFallbackRequired,
  questionId: string,
): Promise<unknown> {
  const { scope, sessionId, logger } = deps;

  logger.info('handleWaitingFallback: starting waiting fallback', {
    elicitId: error.elicitId,
    toolName: error.toolName,
  });

  // Step 1: Send notification FIRST so the LLM knows to call sendElicitationResult
  sendFallbackNotification(deps, error);

  // Step 2: Wait for the result via pub/sub
  return new Promise<unknown>((resolve, reject) => {
    let resolved = false;
    let unsubscribeFn: (() => Promise<void>) | null = null;
    const ttl = error.ttl || DEFAULT_FALLBACK_WAIT_TTL;

    // Helper to safely unsubscribe
    const safeUnsubscribe = (): void => {
      if (unsubscribeFn) {
        unsubscribeFn().catch(() => {
          // Ignore unsubscribe errors after resolution
        });
        unsubscribeFn = null;
      }
    };

    // Set up timeout
    const store = scope.elicitationStore;
    const onTimeout = async (): Promise<void> => {
      // The answer is kept until the run it started has ended
      const answer = await store?.getResolvedResult(error.elicitId, sessionId).catch(() => null);
      if (resolved) return;
      if (answer) {
        timeoutHandle = setTimeout(onTimeout, ttl);
        return;
      }
      resolved = true;
      safeUnsubscribe();
      logger.warn('handleWaitingFallback: timeout waiting for result', {
        elicitId: error.elicitId,
        ttl,
      });
      // Return an error result instead of throwing
      resolve(
        createErrorResult(
          `Elicitation request timed out after ${Math.round(ttl / 1000)} seconds. The user did not respond in time.`,
        ),
      );
    };
    let timeoutHandle = setTimeout(onTimeout, ttl);

    // Subscribe to fallback results
    if (!store) {
      resolved = true;
      clearTimeout(timeoutHandle);
      reject(new ElicitationStoreNotInitializedError());
      return;
    }
    store
      .subscribeFallbackResult(
        error.elicitId,
        (result: FallbackExecutionResult) => {
          if (!resolved && result.questionId === questionId) {
            resolved = true;
            clearTimeout(timeoutHandle);
            safeUnsubscribe();

            logger.info('handleWaitingFallback: received result via pub/sub', {
              elicitId: error.elicitId,
              success: result.success,
            });

            // A tool that failed has its error result
            resolve(result.result ?? createErrorResult(result.error || 'Elicitation fallback execution failed'));
          }
        },
        sessionId,
      )
      .then((unsubscribe) => {
        // Store unsubscribe for cleanup on timeout/success
        if (resolved) {
          // Already resolved, clean up immediately
          unsubscribe().catch(() => {
            // Ignore unsubscribe errors after resolution
          });
        } else {
          // Store for later cleanup
          unsubscribeFn = unsubscribe;
        }
      })
      .catch((err) => {
        if (!resolved) {
          resolved = true;
          clearTimeout(timeoutHandle);
          logger.error('handleWaitingFallback: failed to subscribe', err);
          reject(new ElicitationSubscriptionError(error.elicitId, err instanceof Error ? err : undefined));
        }
      });
  });
}
