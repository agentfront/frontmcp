// file: libs/sdk/src/common/utils/builtin-counters.ts

import { loadCounterFactory } from '../../answer/answer-meter';
import type { MetricsCategory, MetricsOptionsInterface } from '../types/options/metrics';

/**
 * The counters FrontMCP keeps itself on `/metrics`. Every label has a bounded set of values: a registered tool's
 * name, a client platform, an error code, a transport, an HTTP status. No user id, session id or argument.
 */
export const BUILTIN_COUNTERS = {
  toolCalls: 'frontmcp_tool_calls_total',
  toolErrors: 'frontmcp_tool_errors_total',
  httpRequests: 'frontmcp_http_requests_total',
  authRejections: 'frontmcp_auth_rejections_total',
  sessionsOpened: 'frontmcp_session_opened_total',
} as const;

export type BuiltinCounter = keyof typeof BUILTIN_COUNTERS;

const COUNTER_CATEGORY: Record<BuiltinCounter, MetricsCategory> = {
  toolCalls: 'tools',
  toolErrors: 'tools',
  httpRequests: 'http',
  authRejections: 'auth',
  sessionsOpened: 'sessions',
};

const COUNTER_DESCRIPTIONS: Record<BuiltinCounter, string> = {
  toolCalls: 'Tool calls from clients, by tool, client platform and outcome (ok or error)',
  toolErrors: 'Tool calls from clients that failed, by tool and error code',
  httpRequests: 'Requests to the MCP endpoint, by transport and HTTP status',
  authRejections: 'Requests to the MCP endpoint refused as unauthorized (401) or forbidden (403)',
  sessionsOpened: 'MCP sessions opened on this instance, by transport',
};

type CounterFactory = ReturnType<typeof loadCounterFactory>;

/** Whether `/metrics` is on and `include` leaves the counter's category in. */
export function builtinCounterEnabled(
  metrics: Pick<MetricsOptionsInterface, 'enabled' | 'include'> | undefined,
  counter: BuiltinCounter,
): boolean {
  if (metrics?.enabled !== true) return false;
  return !metrics.include || metrics.include.length === 0 || metrics.include.includes(COUNTER_CATEGORY[counter]);
}

/** How many distinct error codes `frontmcp_tool_errors_total` keeps per tool; a later new code counts as `OTHER`. */
export const MAX_ERROR_CODES_PER_TOOL = 20;

const ERROR_CODE_LABEL = /^[A-Za-z][\w.:-]{0,63}$/;
const errorCodesByTool = new Map<string, Set<string>>();

/**
 * A tool's error code as a label, so a remote tool's varying `_meta.code` cannot grow the series without end: a code
 * already kept for the tool, or a new one while it has fewer than {@link MAX_ERROR_CODES_PER_TOOL}; `OTHER` past that
 * or for a code that is not a short identifier; `UNKNOWN` for none.
 */
export function errorCodeLabel(tool: string, code: unknown): string {
  if (typeof code !== 'string' || code.length === 0) return 'UNKNOWN';
  const kept = errorCodesByTool.get(tool) ?? new Set<string>();
  if (kept.has(code)) return code;
  if (!ERROR_CODE_LABEL.test(code) || kept.size >= MAX_ERROR_CODES_PER_TOOL) return 'OTHER';
  kept.add(code);
  errorCodesByTool.set(tool, kept);
  return code;
}

/** Add to a built-in counter when `/metrics` serves it; never throws, so a request is never failed by its count. */
export function countBuiltin(
  metrics: Pick<MetricsOptionsInterface, 'enabled' | 'include'> | undefined,
  counter: BuiltinCounter,
  labels: Record<string, string>,
  createCounter: () => CounterFactory = loadCounterFactory,
): void {
  if (!builtinCounterEnabled(metrics, counter)) return;
  try {
    createCounter()(BUILTIN_COUNTERS[counter], COUNTER_DESCRIPTIONS[counter]).inc(1, labels);
  } catch {
    // @frontmcp/observability is checked when /metrics starts; a count is best effort
  }
}
