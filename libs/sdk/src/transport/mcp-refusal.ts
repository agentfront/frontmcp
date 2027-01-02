/**
 * HTTP refusals on the MCP endpoint: one more path of the error contract.
 *
 * Every refusal the MCP endpoint answers at HTTP level (an IP the filter rejects, a body that is not JSON, a rate
 * limit, an unknown session, a missing token, an error out of the request's flow) is a JSON-RPC error envelope built
 * by `toMcpAnswer`: `{ jsonrpc: '2.0', id, error: { code, message, data: { code, errorId, timestamp, ... } } }`, at
 * the refusal's HTTP status. `id` is the request's id when its body parsed, else `null`. An internal error is masked
 * in production and logged once with the `errorId` the client sees, and a 401 carries its `WWW-Authenticate`
 * challenge. OAuth endpoints, health and custom HTTP routes keep their own formats; only the MCP endpoint answers so.
 *
 * @module transport/mcp-refusal
 */

import { FlowControl } from '../common/interfaces/flow.interface';
import { type HttpOutput } from '../common/schemas/http-output.schema';
import { failureOf, toMcpAnswer, type AnswerLogger, type JsonRpcErrorBody } from '../errors/mcp-answer';
import { InternalMcpError } from '../errors/mcp.error';
import { findMisconfiguration, misconfigurationBody } from '../errors/misconfiguration';
import { InvalidMcpRequestError, RequestIdTooLongError } from '../errors/transport.errors';
import { isRequestId } from './mcp-20260728/request-validation';

/** A JSON-RPC request id, or `null` when the request did not parse or carried none. */
export type JsonRpcId = string | number | null;

/** The method `toMcpAnswer` is told a refusal answers: never `tools/call`, so a refusal is always a JSON-RPC error. */
const REFUSAL_METHOD = 'http';

/**
 * The longest request id taken. MCP gives the id of a request no length, and the server keeps it until the answer is
 * sent; clients write a number, a UUID or a short text.
 */
export const MAX_REQUEST_ID_LENGTH = 1_024;

/** Why a parsed JSON-RPC message, or a list of them, has an id the server does not take; undefined when it has none. */
export function requestIdRefusalOf(body: unknown): InvalidMcpRequestError | undefined {
  const messages: unknown[] = Array.isArray(body) ? body : [body];
  for (const message of messages) {
    const id = (message as { id?: unknown } | null | undefined)?.id;
    if (id === undefined || id === null) continue;
    if (!isRequestId(id)) return new InvalidMcpRequestError('Invalid Request: the id must be a string or a number');
    if (typeof id === 'string' && id.length > MAX_REQUEST_ID_LENGTH) {
      return new RequestIdTooLongError(MAX_REQUEST_ID_LENGTH);
    }
  }
  return undefined;
}

/** The id of a parsed JSON-RPC request body, else `null` (no body, a batch, or an id the server does not take). */
export function requestIdOf(body: unknown): JsonRpcId {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const id = (body as { id?: unknown }).id;
  if (typeof id === 'string') return id.length <= MAX_REQUEST_ID_LENGTH ? id : null;
  return typeof id === 'number' && Number.isFinite(id) ? id : null;
}

/** The JSON-RPC method a parsed request body names, for the log. */
function requestMethodOf(body: unknown): string | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const method = (body as { method?: unknown }).method;
  return typeof method === 'string' ? method : undefined;
}

export interface McpRefusalOptions {
  /** The request's JSON-RPC id. Defaults to `null`. */
  id?: JsonRpcId;
  /** The HTTP status. Defaults to the error's `statusCode` (500 for an error that is not FrontMCP's). */
  status?: number;
  /** Headers added to the answer, such as `Retry-After` or `Allow`. */
  headers?: Record<string, string>;
  /** Logs the answered error once, with its `errorId`. */
  logger?: AnswerLogger;
  /** Context logged next to the error. */
  logContext?: Record<string, unknown>;
  /** Whether to show an internal error's own message and stack. Defaults to `!isProduction()`. */
  isDevelopment?: boolean;
}

/** The JSON-RPC error envelope an HTTP refusal on the MCP endpoint answers with. */
export interface McpRefusalBody {
  jsonrpc: '2.0';
  id: JsonRpcId;
  error: JsonRpcErrorBody;
}

/** A refusal on the MCP endpoint: a JSON body that is a JSON-RPC error envelope. */
export interface McpRefusalOutput {
  kind: 'json';
  status: number;
  contentType: string;
  body: McpRefusalBody;
  headers?: Record<string, string>;
}

/**
 * The answer the MCP endpoint refuses a request with: `error`'s JSON-RPC error (its class decides the code and
 * `data.code`; an error that is not FrontMCP's is a masked `-32603` `SERVER_ERROR`), at its HTTP status, with its
 * `WWW-Authenticate` challenge when it has one.
 */
export function mcpRefusal(error: unknown, options: McpRefusalOptions = {}): McpRefusalOutput {
  const answer = toMcpAnswer(error, {
    method: REFUSAL_METHOD,
    logger: options.logger,
    logContext: options.logContext,
    isDevelopment: options.isDevelopment,
  });
  // A refusal is never a tools/call result; an input request that reaches the HTTP layer is the server's error
  if (answer.outcome !== 'protocol') {
    return mcpRefusal(new InternalMcpError('An input request reached the HTTP layer'), options);
  }
  const refusal = answer;

  const status = options.status ?? statusOf(refusal.error);
  const challenge = (refusal.error as { wwwAuthenticate?: unknown }).wwwAuthenticate;
  const headers = {
    ...(typeof challenge === 'string' && challenge.length > 0 ? { 'WWW-Authenticate': challenge } : {}),
    ...options.headers,
  };
  return {
    kind: 'json',
    status,
    contentType: 'application/json; charset=utf-8',
    body: { jsonrpc: '2.0', id: options.id ?? null, error: withoutStack(refusal.jsonRpc) },
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  };
}

/**
 * A refusal at the HTTP level answers a request before any method runs, often from a caller not yet known: it never
 * carries a stack, which names the server's installation paths, in development either.
 */
function withoutStack(error: JsonRpcErrorBody): JsonRpcErrorBody {
  if (!error.data || !('stack' in error.data)) return error;
  const { stack: _stack, ...data } = error.data;
  return { ...error, data };
}

/** The HTTP status of an answered error: its `statusCode`, else 500. */
function statusOf(error: unknown): number {
  const status = (error as { statusCode?: unknown }).statusCode;
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
}

export interface McpFlowErrorOptions {
  /** The request body, for the JSON-RPC id of the answer and the method in the log. */
  body?: unknown;
  logger?: AnswerLogger;
}

/**
 * Map an error thrown out of the MCP endpoint's `http:request` flow to the answer the client receives: a response a
 * stage made as it is, `undefined` for `next` / `handled` (the caller passes the request on), and a JSON-RPC
 * refusal for anything else. A deployment that is missing a secret still answers its `server_misconfigured` body
 * (#546): it is the deployment that is wrong, on every endpoint, not the request.
 */
export function mcpFlowErrorOutput(error: unknown, options: McpFlowErrorOptions = {}): HttpOutput | undefined {
  const misconfiguration = findMisconfiguration(error);
  if (misconfiguration) {
    options.logger?.error('Server misconfigured', { code: misconfiguration.code });
    return {
      kind: 'json',
      status: 500,
      contentType: 'application/json; charset=utf-8',
      body: misconfigurationBody(misconfiguration),
    };
  }
  if (error instanceof FlowControl) {
    if (error.type === 'respond') return error.output as HttpOutput;
    if (error.type === 'next' || error.type === 'handled') return undefined;
  }
  const method = requestMethodOf(options.body);
  return mcpRefusal(failureOf(error), {
    id: requestIdOf(options.body),
    logger: options.logger,
    ...(method ? { logContext: { requestMethod: method } } : {}),
  });
}
