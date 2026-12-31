/**
 * @file mcp-20260728.ts
 * @description The wire format of MCP protocol revision 2026-07-28: per-request `_meta` and mirrored headers
 */

import {
  MCP_20260728_ADDED_METHODS,
  PROTOCOL_2026_07_28,
  SUBSCRIPTIONS_ACKNOWLEDGED_METHOD,
  type SubscriptionFilter,
} from '@frontmcp/protocol';
import { buildMcpRequestHeaders } from '@frontmcp/sdk';

import type { JsonRpcRequest, JsonRpcResponse } from './transport.interface';

/** Whether a request travels as 2026-07-28: the client speaks it, or the method exists only in it. */
export function isStatelessRequest(protocolVersion: string | undefined, method: string | undefined): boolean {
  if (protocolVersion === PROTOCOL_2026_07_28) return true;
  return (MCP_20260728_ADDED_METHODS as readonly string[]).includes(method ?? '');
}

/** The request with the client's `_meta` added; keys the caller set in `_meta` win. */
export function withRequestMeta(message: JsonRpcRequest, meta: Record<string, unknown>): JsonRpcRequest {
  const params = message.params ?? {};
  const callerMeta = params['_meta'] as Record<string, unknown> | undefined;
  return { ...message, params: { ...params, _meta: { ...meta, ...callerMeta } } };
}

/** The headers a 2026-07-28 request mirrors from its body. `inputSchema` is the called tool's or event type's, when known. */
export function revisionHeaders(message: JsonRpcRequest | undefined, inputSchema?: unknown): Record<string, string> {
  return message ? buildMcpRequestHeaders(message, inputSchema) : { 'MCP-Protocol-Version': PROTOCOL_2026_07_28 };
}

/** The JSON-RPC error an HTTP error's body carries, if it carries one. */
export function jsonRpcErrorIn(body: string): JsonRpcResponse | undefined {
  try {
    const parsed = JSON.parse(body) as Partial<JsonRpcResponse>;
    const error = parsed.error;
    if (typeof error?.code !== 'number' || typeof error.message !== 'string') return undefined;
    return { jsonrpc: '2.0', id: parsed.id ?? null, error };
  } catch {
    return undefined;
  }
}

/**
 * The JSON-RPC error a refused request's body carries, as `jsonRpcErrorIn` reads it. A 401 or 403 keeps its code and
 * `data`, and its message starts `HTTP 401` / `HTTP 403`, which the client's authentication handling reads.
 */
export function httpRefusalIn(status: number, body: string): JsonRpcResponse | undefined {
  const refusal = jsonRpcErrorIn(body);
  if (!refusal?.error || (status !== 401 && status !== 403)) return refusal;
  return { ...refusal, error: { ...refusal.error, message: `HTTP ${status}: ${refusal.error.message}` } };
}

/** The filter a `notifications/subscriptions/acknowledged` event acknowledges, or undefined for any other event. */
export function acknowledgedFilterIn(eventData: string): SubscriptionFilter | undefined {
  try {
    const message = JSON.parse(eventData) as { method?: unknown; params?: { notifications?: SubscriptionFilter } };
    if (message.method !== SUBSCRIPTIONS_ACKNOWLEDGED_METHOD) return undefined;
    return message.params?.notifications ?? {};
  } catch {
    return undefined;
  }
}
