/**
 * What a request handler throws for a failure: the JSON-RPC error of the error's answer (`toMcpAnswer`), so every
 * method answers an error class the same, masked in production, with `data.code` and `data.errorId`.
 *
 * @module transport/mcp-handlers/mcp-error.utils
 */

import { frameworkMcpError } from '@frontmcp/protocol';

import {
  toMcpAnswer,
  type AnswerClient,
  type AnswerLogger,
  type McpAnswerContext,
  type UrlInputExchange,
} from '../../errors';
import { resultTextOf } from '../../errors/mcp-answer';
import { supportsElicitation, type ClientCapabilities } from '../../notification/notification.service';

/** Where a 2025-era session's client capabilities are kept, and whether the server enables elicitation. */
export interface ClientCapabilitiesSource {
  getClientCapabilities(sessionId: string, authInfo?: object): ClientCapabilities | undefined;
  readonly elicitationEnabled: boolean;
}

/** The 2026-07-28 dispatcher's MRTR exchange, as the dispatcher puts it on a handler's `ctx`. */
interface InputExchangeOnCtx extends UrlInputExchange {
  supportsElicitation(mode: 'form' | 'url'): boolean;
}

/**
 * What the client that sent a request can take, from the handler's `ctx`: on 2026-07-28 the request's own
 * `clientCapabilities` (through the MRTR exchange the dispatcher put on `ctx`, which also asks for input), and on a
 * 2025-era session the capabilities its client declared at `initialize`. Nothing unless the server enables
 * elicitation (`elicitation.enabled`). The same checks `this.elicit()` makes.
 */
export function answerClientOf(ctx: unknown, sessions?: ClientCapabilitiesSource): AnswerClient | undefined {
  if (sessions?.elicitationEnabled !== true) return undefined;
  const exchange = (ctx as { mrtrExchange?: InputExchangeOnCtx } | undefined)?.mrtrExchange;
  if (exchange && typeof exchange.resolveElicitation === 'function') {
    return { urlElicitation: exchange.supportsElicitation('url') === true, inputExchange: exchange };
  }
  const authInfo = (ctx as { authInfo?: { sessionId?: unknown } } | undefined)?.authInfo;
  if (typeof authInfo?.sessionId !== 'string') return undefined;
  return { urlElicitation: supportsElicitation(sessions.getClientCapabilities(authInfo.sessionId, authInfo), 'url') };
}

/**
 * The context a handler answers with: its method, the protocol revision the dispatcher put on `ctx`, and, with
 * `sessions`, what the client can take (see {@link answerClientOf}).
 */
export function answerContextOf(
  method: string,
  ctx: unknown,
  options: { logger?: AnswerLogger; logContext?: Record<string, unknown>; sessions?: ClientCapabilitiesSource } = {},
): McpAnswerContext {
  const protocolVersion = (ctx as { protocolVersion?: unknown } | undefined)?.protocolVersion;
  const client = answerClientOf(ctx, options.sessions);
  return {
    method,
    ...(typeof protocolVersion === 'string' ? { protocolVersion } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.logContext ? { logContext: options.logContext } : {}),
    ...(client ? { client } : {}),
  };
}

/**
 * The error a handler throws for a failure: a request for client input as it is (the 2026-07-28 dispatcher answers
 * it with an `input_required` result), otherwise the protocol `McpError` of its answer. The answer's error is logged
 * once, with the `errorId` the client sees, when `context.logger` is set.
 */
export function protocolErrorOf(error: unknown, context: McpAnswerContext): Error {
  const answer = toMcpAnswer(error, context);
  if (answer.outcome === 'signal') return answer.signal;
  if (answer.outcome === 'result') {
    // Only `tools/call` answers with a result; its handler turns the answer into one itself
    const text = resultTextOf(answer.result);
    return frameworkMcpError(-32603, text, answer.result._meta);
  }
  return frameworkMcpError(answer.jsonRpc.code, answer.jsonRpc.message, answer.jsonRpc.data);
}
