/**
 * ObservabilityHooks — comprehensive auto-instrumentation for FrontMCP.
 *
 * Provides full-depth visibility across the ENTIRE FrontMCP system:
 * - HTTP request flow (every stage: traceRequest → auth → route → transport → finalize)
 * - Tool/Resource/Prompt/Agent execution (every flow stage as span events)
 * - Auth flows (verify, session, OAuth token/authorize/callback)
 * - Skill flows (search, load, HTTP endpoints)
 * - Elicitation flows (request, result)
 * - External fetch calls
 * - Session lifecycle
 * - Plugin initialization
 *
 * Architecture:
 * - Single trace ID per request (from FrontMcpContext.traceContext)
 * - Session tracing ID = truncated SHA-256 hash (not the real session ID)
 * - Root span per flow type (HTTP, RPC, execution)
 * - Every flow stage recorded as a timed span event
 * - Error status propagated to parent spans
 */

import {
  context as otelContext,
  SpanKind,
  SpanStatusCode,
  trace,
  type Context as OTelContext,
  type Span,
  type Tracer,
} from '@opentelemetry/api';

import {
  addHookObserver,
  FlowControl,
  InternalMcpError,
  isAnonymousSubject,
  toMcpError,
  type HookObserver,
} from '@frontmcp/sdk';
import { redactSecrets, sha256Hex } from '@frontmcp/utils';

import { FrontMcpAttributes, McpAttributes, type TracingOptions } from '../otel/otel.types';
import { setAuthResult, startAuthSpan } from '../otel/spans/auth.span';
import { redactedPartsOf, setFetchResponseStatus, startFetchSpan } from '../otel/spans/fetch.span';
import { startHookSpan } from '../otel/spans/hook.span';
import { setHttpResponseStatus, startHttpServerSpan } from '../otel/spans/http-server.span';
import { startPromptSpan } from '../otel/spans/prompt.span';
import { startResourceSpan } from '../otel/spans/resource.span';
import { startRpcSpan } from '../otel/spans/rpc.span';
import { endSpanError, endSpanOk, startSpan } from '../otel/spans/span.utils';
import { emitStartupReport, type StartupTelemetryData } from '../otel/spans/startup.span';
import { startToolSpan } from '../otel/spans/tool.span';
import { setTransportRequestType, startTransportSpan } from '../otel/spans/transport.span';
import { createOTelContextFromTrace, type TraceContextLike } from '../otel/trace-context-bridge';

// ─────────────────────────────────────────────────────────────────────────────
// Span storage keys (symbols to avoid user-state collision)
// ─────────────────────────────────────────────────────────────────────────────

/** Root span for the current flow (HTTP server span or RPC span) */
export const SPAN_KEY = Symbol.for('frontmcp:otel:span');
/** OTel context containing the root span (for child span parenting) */
export const SPAN_CTX_KEY = Symbol.for('frontmcp:otel:span-ctx');
/** Execution span (tool/resource/prompt/agent child span) */
export const EXEC_SPAN_KEY = Symbol.for('frontmcp:otel:exec-span');
/** What the span of each request of the tool left out of its URL */
const FETCH_REDACTED_KEY = Symbol.for('frontmcp:otel:fetch-redacted');
/** Active telemetry span — stored on FrontMcpContext.set() so TelemetryAccessor can read it */
export const ACTIVE_SPAN_KEY = Symbol.for('frontmcp:otel:active-span');
/** Active OTel context for child span parenting from TelemetryAccessor */
export const ACTIVE_OTEL_CTX_KEY = Symbol.for('frontmcp:otel:active-otel-ctx');
/** Timestamp of the last recorded stage event */
export const STAGE_TS_KEY = Symbol.for('frontmcp:otel:stage-ts');
/** Whether the flow's spans get `stage.*` events (`tracing.flowStageEvents`) */
const STAGE_EVENTS_KEY = Symbol.for('frontmcp:otel:stage-events');
/** OTel context of the request's HTTP span, on the FrontMcpContext: the parent of the spans of the flows it runs */
export const HTTP_SPAN_CTX_KEY = Symbol.for('frontmcp:otel:http-span-ctx');

// ─────────────────────────────────────────────────────────────────────────────
// Utilities
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Generate a privacy-safe session tracing ID.
 * 16-char truncated SHA-256 — sufficient for trace correlation,
 * not reversible to the original session ID.
 */
export function sessionTracingId(sessionId: string): string {
  return sha256Hex(sessionId).slice(0, 16);
}

function getTracer(): Tracer {
  return trace.getTracer('@frontmcp/observability');
}

/** Minimal context shape to avoid tight coupling to FrontMcpContext. */
interface FlowRequestContext {
  get?(key: symbol): unknown;
  set?(key: symbol, value: unknown): void;
  requestId: string;
  sessionId: string;
  scopeId: string;
  traceContext: TraceContextLike;
  authInfo?: {
    clientId?: string;
    scopes?: string[];
    extra?: Record<string, unknown>;
  };
  metadata?: {
    customHeaders?: Record<string, string>;
  };
  config?: {
    autoInjectTracingHeaders?: boolean;
  };
}

/** Minimal interface for flow context objects passed to hooks. */
export interface FlowContextLike {
  get?(key: symbol): unknown;

  state?: Record<symbol | string, any>;
}

/** Try to extract FrontMcpContext from a flow context. */
function extractContext(flowCtx: FlowContextLike): FlowRequestContext | undefined {
  try {
    const ctx = flowCtx.get?.(Symbol.for('frontmcp:CONTEXT')) as FlowRequestContext | undefined;
    if (ctx) return ctx;
  } catch {
    /* ignore */
  }
  return flowCtx.state?.ctx ?? flowCtx.state?.frontmcpContext;
}

/**
 * Store the active execution span on the FrontMcpContext so that
 * TelemetryAccessor can read it for addEvent/setAttributes.
 *
 * The context.set/get store is the correct place because it's
 * per-request and available to CONTEXT-scoped providers.
 */
function storeActiveSpan(flowCtx: any, span: Span, otelCtx: OTelContext): void {
  try {
    const ctx = flowCtx.get?.(Symbol.for('frontmcp:CONTEXT'));
    if (ctx && typeof ctx.set === 'function') {
      ctx.set(ACTIVE_SPAN_KEY, span);
      ctx.set(ACTIVE_OTEL_CTX_KEY, otelCtx);
    }
  } catch {
    /* ignore */
  }
}

function clearActiveSpan(flowCtx: any): void {
  try {
    const ctx = flowCtx.get?.(Symbol.for('frontmcp:CONTEXT'));
    if (ctx && typeof ctx.delete === 'function') {
      ctx.delete(ACTIVE_SPAN_KEY);
      ctx.delete(ACTIVE_OTEL_CTX_KEY);
    }
  } catch {
    /* ignore */
  }
}

/** Keeps a flow's root span and its context on the flow state, and whether it records stage events. */
function beginFlowSpan(flowCtx: any, options: TracingOptions, span: Span, spanCtx: OTelContext): void {
  flowCtx.state[SPAN_KEY] = span;
  flowCtx.state[SPAN_CTX_KEY] = spanCtx;
  flowCtx.state[STAGE_TS_KEY] = Date.now();
  flowCtx.state[STAGE_EVENTS_KEY] = options.flowStageEvents !== false;
}

/** The parent of a flow's span: the request's HTTP span, else the caller's span from `traceparent`. */
function parentContextOf(ctx: FlowRequestContext): OTelContext {
  return (ctx.get?.(HTTP_SPAN_CTX_KEY) as OTelContext | undefined) ?? createOTelContextFromTrace(ctx.traceContext);
}

/** Why a flow failed, as the client sees it in production. */
export interface FlowFailure {
  /** The error itself: what `this.fail()` was given, not the control-flow signal that carried it */
  error: Error;
  type: string;
  message: string;
  code: string;
  errorId: string;
}

/** The failure behind a flow's `state.flowError`, mapped as the SDK maps it for the client (same error ID). */
export function flowFailureOf(flowError: unknown): FlowFailure {
  const failed = (flowError as { originalError?: unknown } | undefined)?.originalError;
  const error =
    flowError instanceof FlowControl
      ? failed instanceof Error
        ? failed
        : new InternalMcpError(`Flow ended with: ${flowError.type}`)
      : flowError instanceof Error
        ? flowError
        : new Error(String(flowError));
  const reported = toMcpError(error);
  return {
    error,
    type: reported.name,
    message: reported.getTelemetryMessage(),
    code: reported.code,
    errorId: reported.errorId,
  };
}

/** Ends a span of a failed flow with status ERROR and an `exception` event of the failure, `redacted` left out of both. */
function endFailedSpan(span: Span, flowError: unknown, redacted: readonly string[] = []): void {
  const failure = flowFailureOf(flowError);
  const message = redactSecrets(failure.message, redacted) as string;
  span.setStatus({ code: SpanStatusCode.ERROR, message });
  span.recordException({
    name: failure.type,
    message,
    code: failure.code,
    stack: redactSecrets(failure.error.stack, redacted) as string | undefined,
  });
  span.end();
}

/** The W3C `traceparent` that names `span` as the parent of the work it calls. */
function traceparentOf(span: Span): string {
  const { traceId, spanId, traceFlags } = span.spanContext();
  return `00-${traceId}-${spanId}-${traceFlags.toString(16).padStart(2, '0')}`;
}

/** Record a timed stage event on a span, showing stage duration. */
function recordStageEvent(span: Span, stageName: string, state: any): void {
  if (state[STAGE_EVENTS_KEY] === false) return;
  const now = Date.now();
  const prev = state[STAGE_TS_KEY] as number | undefined;
  const attributes: Record<string, string | number> = {};
  if (prev) {
    attributes['duration_ms'] = now - prev;
  }
  state[STAGE_TS_KEY] = now;
  span.addEvent(`stage.${stageName}`, attributes);
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP Request Flow — scope:http-request
// Stages: traceRequest → acquireQuota → acquireSemaphore → checkAuthorization →
//         router → handle* → audit → metrics → release* → finalize
// ─────────────────────────────────────────────────────────────────────────────

export function onHttpWillTrace(options: TracingOptions, flowCtx: any): void {
  if (options.httpSpans === false) return;
  const ctx = extractContext(flowCtx);
  if (!ctx) return;

  const tracer = getTracer();
  const parentOTelCtx = createOTelContextFromTrace(ctx.traceContext);
  const sessionHash = sessionTracingId(ctx.sessionId);

  const { span, context: spanCtx } = startHttpServerSpan(tracer, {
    method: ctx.metadata?.customHeaders?.['x-http-method'] ?? 'POST',
    path: ctx.metadata?.customHeaders?.['x-url-path'] ?? '/',
    scopeId: ctx.scopeId,
    requestId: ctx.requestId,
    parentContext: parentOTelCtx,
  });

  span.setAttribute(McpAttributes.SESSION_ID, sessionHash);
  span.setAttribute(FrontMcpAttributes.SESSION_ID_HASH, sessionHash);

  ctx.set?.(HTTP_SPAN_CTX_KEY, spanCtx);
  beginFlowSpan(flowCtx, options, span, spanCtx);
  recordStageEvent(span, 'traceRequest', flowCtx.state);
}

export function onHttpWillAcquireQuota(flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (span) recordStageEvent(span, 'acquireQuota', flowCtx.state);
}

export function onHttpDidAcquireQuota(flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (span) recordStageEvent(span, 'acquireQuota.done', flowCtx.state);
}

export function onHttpWillCheckAuth(flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (span) recordStageEvent(span, 'checkAuthorization', flowCtx.state);
}

export function onHttpDidCheckAuth(flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (span) recordStageEvent(span, 'checkAuthorization.done', flowCtx.state);
}

export function onHttpWillRoute(flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (span) recordStageEvent(span, 'router', flowCtx.state);
}

export function onHttpDidRoute(flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (span) recordStageEvent(span, 'router.done', flowCtx.state);
}

export function onHttpDidFinalize(flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (!span) return;

  recordStageEvent(span, 'finalize', flowCtx.state);

  const statusCode = flowCtx.state?.statusCode ?? 200;
  setHttpResponseStatus(span, statusCode);

  if (statusCode >= 400) {
    endSpanError(span, `HTTP ${statusCode}`);
  } else {
    endSpanOk(span);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Tool Call Flow — tools:call-tool
// Stages: parseInput → ensureRemoteCapabilities → findTool →
//         checkToolAuthorization → createToolCallContext → acquireQuota →
//         acquireSemaphore → validateInput → execute → validateOutput →
//         releaseSemaphore → releaseQuota → applyUI → finalize
// ─────────────────────────────────────────────────────────────────────────────

export function onToolWillParse(options: TracingOptions, flowCtx: any): void {
  if (options.executionSpans === false) return;
  const ctx = extractContext(flowCtx);
  if (!ctx) return;

  const tracer = getTracer();
  const parentOTelCtx = parentContextOf(ctx);
  const sessionHash = sessionTracingId(ctx.sessionId);

  const { span, context: spanCtx } = startRpcSpan(tracer, {
    method: 'tools/call',
    scopeId: ctx.scopeId,
    sessionIdHash: sessionHash,
    parentContext: parentOTelCtx,
  });

  beginFlowSpan(flowCtx, options, span, spanCtx);
  recordStageEvent(span, 'parseInput', flowCtx.state);
}

export function onToolWillFindTool(flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (span) recordStageEvent(span, 'findTool', flowCtx.state);
}

export function onToolWillCheckAuth(flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (span) recordStageEvent(span, 'checkToolAuthorization', flowCtx.state);
}

export function onEntryWillCheckAuthorities(flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (span) recordStageEvent(span, 'checkEntryAuthorities', flowCtx.state);
}

export function onEntryDidCheckAuthorities(flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (!span) return;
  recordStageEvent(span, 'checkEntryAuthorities.done', flowCtx.state);
  span.setAttribute('auth.authorities.result', 'granted');
}

export function onToolWillCreateContext(flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (span) recordStageEvent(span, 'createToolCallContext', flowCtx.state);
}

export function onToolWillValidateInput(flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (span) recordStageEvent(span, 'validateInput', flowCtx.state);
}

export function onToolWillExecute(options: TracingOptions, flowCtx: any): void {
  if (options.executionSpans === false) return;

  const ctx = extractContext(flowCtx);
  const rpcCtx: OTelContext | undefined = flowCtx.state?.[SPAN_CTX_KEY];
  const tracer = getTracer();

  const toolName = flowCtx.state?.input?.name ?? 'unknown';
  const toolOwner = flowCtx.state?._toolOwnerId;
  const enduser = ctx?.authInfo;

  const { span: toolSpan, context: toolOTelCtx } = startToolSpan(tracer, {
    name: toolName,
    owner: toolOwner,
    enduserId: enduser?.clientId ?? (enduser?.extra?.sub as string | undefined),
    enduserScope: Array.isArray(enduser?.scopes) ? enduser.scopes.join(' ') : undefined,
    parentContext: rpcCtx,
  });

  flowCtx.state[EXEC_SPAN_KEY] = toolSpan;
  flowCtx.state[STAGE_TS_KEY] = Date.now();
  recordStageEvent(toolSpan, 'execute.start', flowCtx.state);

  // Store on FrontMcpContext so TelemetryAccessor.addEvent/setAttributes
  // target the correct parent span
  storeActiveSpan(flowCtx, toolSpan, toolOTelCtx);
}

export function onToolDidExecute(options: TracingOptions, flowCtx: any): void {
  const toolSpan: Span | undefined = flowCtx.state?.[EXEC_SPAN_KEY];
  if (!toolSpan) return;
  recordStageEvent(toolSpan, 'execute.done', flowCtx.state);
  endSpanOk(toolSpan);
  flowCtx.state[EXEC_SPAN_KEY] = undefined;
  clearActiveSpan(flowCtx);
}

export function onToolWillValidateOutput(flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (span) recordStageEvent(span, 'validateOutput', flowCtx.state);
}

export function onToolWillApplyUI(flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (span) recordStageEvent(span, 'applyUI', flowCtx.state);
}

export function onToolDidFinalize(flowCtx: any): void {
  const rpcSpan: Span | undefined = flowCtx.state?.[SPAN_KEY];
  const toolSpan: Span | undefined = flowCtx.state?.[EXEC_SPAN_KEY];
  const error = flowCtx.state?.flowError;

  if (error) {
    // The tool can throw the error of a request on, or quote it
    const fetched: string[] | undefined = flowCtx.state[FETCH_REDACTED_KEY];
    if (toolSpan) endFailedSpan(toolSpan, error, fetched);
    if (rpcSpan) endFailedSpan(rpcSpan, error, fetched);
  } else if (rpcSpan) {
    recordStageEvent(rpcSpan, 'finalize', flowCtx.state);
    endSpanOk(rpcSpan);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Resource Read Flow — resources:read-resource
// Stages: parseInput → ensureRemoteCapabilities → findResource →
//         createResourceContext → execute → validateOutput → finalize
// ─────────────────────────────────────────────────────────────────────────────

export function onResourceWillParse(options: TracingOptions, flowCtx: any): void {
  if (options.executionSpans === false) return;
  const ctx = extractContext(flowCtx);
  if (!ctx) return;

  const tracer = getTracer();
  const parentOTelCtx = parentContextOf(ctx);
  const sessionHash = sessionTracingId(ctx.sessionId);

  const { span, context: spanCtx } = startRpcSpan(tracer, {
    method: 'resources/read',
    scopeId: ctx.scopeId,
    sessionIdHash: sessionHash,
    parentContext: parentOTelCtx,
  });

  beginFlowSpan(flowCtx, options, span, spanCtx);
  recordStageEvent(span, 'parseInput', flowCtx.state);
}

export function onResourceWillFind(flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (span) recordStageEvent(span, 'findResource', flowCtx.state);
}

export function onResourceWillExecute(options: TracingOptions, flowCtx: any): void {
  if (options.executionSpans === false) return;
  const rpcCtx: OTelContext | undefined = flowCtx.state?.[SPAN_CTX_KEY];
  const tracer = getTracer();
  const uri = flowCtx.state?.input?.uri ?? 'unknown';

  const { span: resSpan, context: resOTelCtx } = startResourceSpan(tracer, { uri, parentContext: rpcCtx });
  flowCtx.state[EXEC_SPAN_KEY] = resSpan;
  flowCtx.state[STAGE_TS_KEY] = Date.now();
  recordStageEvent(resSpan, 'execute.start', flowCtx.state);
  storeActiveSpan(flowCtx, resSpan, resOTelCtx);
}

export function onResourceDidExecute(flowCtx: any): void {
  const resSpan: Span | undefined = flowCtx.state?.[EXEC_SPAN_KEY];
  if (!resSpan) return;
  recordStageEvent(resSpan, 'execute.done', flowCtx.state);
  endSpanOk(resSpan);
  flowCtx.state[EXEC_SPAN_KEY] = undefined;
  clearActiveSpan(flowCtx);
}

export function onResourceDidFinalize(flowCtx: any): void {
  const rpcSpan: Span | undefined = flowCtx.state?.[SPAN_KEY];
  const resSpan: Span | undefined = flowCtx.state?.[EXEC_SPAN_KEY];
  const error = flowCtx.state?.flowError;
  if (error) {
    if (resSpan) endFailedSpan(resSpan, error);
    if (rpcSpan) endFailedSpan(rpcSpan, error);
  } else if (rpcSpan) {
    recordStageEvent(rpcSpan, 'finalize', flowCtx.state);
    endSpanOk(rpcSpan);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Prompt Flow — prompts:get-prompt
// Stages: parseInput → ensureRemoteCapabilities → findPrompt →
//         createPromptContext → execute → validateOutput → finalize
// ─────────────────────────────────────────────────────────────────────────────

export function onPromptWillParse(options: TracingOptions, flowCtx: any): void {
  if (options.executionSpans === false) return;
  const ctx = extractContext(flowCtx);
  if (!ctx) return;

  const tracer = getTracer();
  const parentOTelCtx = parentContextOf(ctx);
  const sessionHash = sessionTracingId(ctx.sessionId);

  const { span, context: spanCtx } = startRpcSpan(tracer, {
    method: 'prompts/get',
    scopeId: ctx.scopeId,
    sessionIdHash: sessionHash,
    parentContext: parentOTelCtx,
  });

  beginFlowSpan(flowCtx, options, span, spanCtx);
  recordStageEvent(span, 'parseInput', flowCtx.state);
}

export function onPromptWillFind(flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (span) recordStageEvent(span, 'findPrompt', flowCtx.state);
}

export function onPromptWillExecute(options: TracingOptions, flowCtx: any): void {
  if (options.executionSpans === false) return;
  const rpcCtx: OTelContext | undefined = flowCtx.state?.[SPAN_CTX_KEY];
  const tracer = getTracer();
  const promptName = flowCtx.state?.input?.name ?? 'unknown';

  const { span: promptSpan, context: promptOTelCtx } = startPromptSpan(tracer, {
    name: promptName,
    parentContext: rpcCtx,
  });
  flowCtx.state[EXEC_SPAN_KEY] = promptSpan;
  flowCtx.state[STAGE_TS_KEY] = Date.now();
  recordStageEvent(promptSpan, 'execute.start', flowCtx.state);
  storeActiveSpan(flowCtx, promptSpan, promptOTelCtx);
}

export function onPromptDidExecute(flowCtx: any): void {
  const promptSpan: Span | undefined = flowCtx.state?.[EXEC_SPAN_KEY];
  if (!promptSpan) return;
  recordStageEvent(promptSpan, 'execute.done', flowCtx.state);
  endSpanOk(promptSpan);
  flowCtx.state[EXEC_SPAN_KEY] = undefined;
  clearActiveSpan(flowCtx);
}

export function onPromptDidFinalize(flowCtx: any): void {
  const rpcSpan: Span | undefined = flowCtx.state?.[SPAN_KEY];
  const promptSpan: Span | undefined = flowCtx.state?.[EXEC_SPAN_KEY];
  const error = flowCtx.state?.flowError;
  if (error) {
    if (promptSpan) endFailedSpan(promptSpan, error);
    if (rpcSpan) endFailedSpan(rpcSpan, error);
  } else if (rpcSpan) {
    recordStageEvent(rpcSpan, 'finalize', flowCtx.state);
    endSpanOk(rpcSpan);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Agent Call Flow — agents:call-agent
// Stages: parseInput → findAgent → checkAgentAuthorization → createAgentContext →
//         acquireQuota → acquireSemaphore → validateInput → execute →
//         validateOutput → releaseSemaphore → releaseQuota → finalize
// ─────────────────────────────────────────────────────────────────────────────

export function onAgentWillParse(options: TracingOptions, flowCtx: any): void {
  if (options.executionSpans === false) return;
  const ctx = extractContext(flowCtx);
  if (!ctx) return;

  const tracer = getTracer();
  const parentOTelCtx = parentContextOf(ctx);
  const sessionHash = sessionTracingId(ctx.sessionId);

  const { span, context: spanCtx } = startRpcSpan(tracer, {
    method: 'agents/call',
    scopeId: ctx.scopeId,
    sessionIdHash: sessionHash,
    parentContext: parentOTelCtx,
  });

  beginFlowSpan(flowCtx, options, span, spanCtx);
  recordStageEvent(span, 'parseInput', flowCtx.state);
}

export function onAgentWillFind(flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (span) recordStageEvent(span, 'findAgent', flowCtx.state);
}

export function onAgentWillExecute(options: TracingOptions, flowCtx: any): void {
  if (options.executionSpans === false) return;
  const rpcCtx: OTelContext | undefined = flowCtx.state?.[SPAN_CTX_KEY];
  const tracer = getTracer();
  const agentName = flowCtx.state?.input?.name ?? 'unknown';

  const { span: agentSpan } = startSpan(tracer, {
    name: `agent ${agentName}`,
    kind: SpanKind.INTERNAL,
    attributes: {
      [FrontMcpAttributes.FLOW_NAME]: 'agents:call-agent',
      [McpAttributes.COMPONENT_TYPE]: 'agent',
      [McpAttributes.COMPONENT_KEY]: `agent:${agentName}`,
    },
    parentContext: rpcCtx,
  });

  const agentOTelCtx = trace.setSpan(rpcCtx ?? otelContext.active(), agentSpan);
  flowCtx.state[EXEC_SPAN_KEY] = agentSpan;
  flowCtx.state[STAGE_TS_KEY] = Date.now();
  recordStageEvent(agentSpan, 'execute.start', flowCtx.state);
  storeActiveSpan(flowCtx, agentSpan, agentOTelCtx);
}

export function onAgentDidExecute(flowCtx: any): void {
  const agentSpan: Span | undefined = flowCtx.state?.[EXEC_SPAN_KEY];
  if (!agentSpan) return;
  recordStageEvent(agentSpan, 'execute.done', flowCtx.state);
  endSpanOk(agentSpan);
  flowCtx.state[EXEC_SPAN_KEY] = undefined;
  clearActiveSpan(flowCtx);
}

export function onAgentDidFinalize(flowCtx: any): void {
  const rpcSpan: Span | undefined = flowCtx.state?.[SPAN_KEY];
  const agentSpan: Span | undefined = flowCtx.state?.[EXEC_SPAN_KEY];
  const error = flowCtx.state?.flowError;
  if (error) {
    if (agentSpan) endFailedSpan(agentSpan, error);
    if (rpcSpan) endFailedSpan(rpcSpan, error);
  } else if (rpcSpan) {
    recordStageEvent(rpcSpan, 'finalize', flowCtx.state);
    endSpanOk(rpcSpan);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Generic flow span helper for flows without dedicated hooks
// (skills, lists, completions, elicitation, auth)
// ─────────────────────────────────────────────────────────────────────────────

export function onGenericFlowWillStart(flowName: string, options: TracingOptions, flowCtx: any): void {
  if (options.executionSpans === false) return;
  const ctx = extractContext(flowCtx);
  if (!ctx) return;

  const tracer = getTracer();
  const parentOTelCtx = parentContextOf(ctx);
  const sessionHash = sessionTracingId(ctx.sessionId);

  const { span, context: spanCtx } = startSpan(tracer, {
    name: flowName,
    kind: SpanKind.INTERNAL,
    attributes: {
      [FrontMcpAttributes.FLOW_NAME]: flowName,
      [McpAttributes.SESSION_ID]: sessionHash,
      [FrontMcpAttributes.SESSION_ID_HASH]: sessionHash,
      [FrontMcpAttributes.SCOPE_ID]: ctx.scopeId,
      [FrontMcpAttributes.REQUEST_ID]: ctx.requestId,
    },
    parentContext: parentOTelCtx,
  });

  beginFlowSpan(flowCtx, options, span, spanCtx);
}

export function onGenericFlowStage(stageName: string, flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (span) recordStageEvent(span, stageName, flowCtx.state);
}

export function onGenericFlowDidFinalize(flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (!span) return;
  const error = flowCtx.state?.flowError;
  if (error) {
    endFailedSpan(span, error);
  } else {
    endSpanOk(span);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Transport Flow Hooks (SSE, Streamable HTTP, Stateless HTTP)
// ─────────────────────────────────────────────────────────────────────────────

export function onTransportWillStart(transportType: string, options: TracingOptions, flowCtx: any): void {
  if (options.transportSpans === false) return;
  const ctx = extractContext(flowCtx);
  if (!ctx) return;

  const tracer = getTracer();
  const parentOTelCtx = parentContextOf(ctx);
  const sessionHash = sessionTracingId(ctx.sessionId);

  const { span, context: spanCtx } = startTransportSpan(tracer, {
    type: transportType,
    sessionIdHash: sessionHash,
    parentContext: parentOTelCtx,
  });

  beginFlowSpan(flowCtx, options, span, spanCtx);
  recordStageEvent(span, 'parseInput', flowCtx.state);
}

export function onTransportDidRoute(flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (!span) return;
  recordStageEvent(span, 'router', flowCtx.state);
  // Record request type from state if available
  const requestType = flowCtx.state?.requestType;
  if (requestType) setTransportRequestType(span, requestType);
}

export function onTransportStage(stageName: string, flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (span) recordStageEvent(span, stageName, flowCtx.state);
}

export function onTransportDidFinalize(flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[SPAN_KEY];
  if (!span) return;
  recordStageEvent(span, 'cleanup', flowCtx.state);
  const error = flowCtx.state?.flowError;
  if (error) {
    endFailedSpan(span, error);
  } else {
    endSpanOk(span);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Authentication of an HTTP request (its `checkAuthorization` stage, which runs session:verify)
// ─────────────────────────────────────────────────────────────────────────────

/** The span of the HTTP request's authentication, on the HTTP flow's state */
const AUTH_SPAN_KEY = Symbol.for('frontmcp:otel:auth-span');

interface VerifyResultLike {
  kind?: string;
  authorization?: { user?: { sub?: unknown } };
}

/** How `session:verify` answered: `authorized`, `anonymous` (an anonymous subject), `unauthorized` or `forbidden`. */
function authResultOf(verifyResult: VerifyResultLike | undefined): string {
  const kind = verifyResult?.kind ?? 'unauthorized';
  const sub = verifyResult?.authorization?.user?.sub;
  if (kind === 'authorized' && (typeof sub !== 'string' || isAnonymousSubject(sub))) return 'anonymous';
  return kind;
}

/** Opens the `auth session:verify` span of the request's authentication, inside its HTTP span. */
export function onHttpWillAuthenticate(options: TracingOptions, flowCtx: any): void {
  if (options.authSpans === false || !flowCtx.state) return;
  const ctx = extractContext(flowCtx);
  if (!ctx) return;
  const { span } = startAuthSpan(getTracer(), { flowName: 'session:verify', parentContext: parentContextOf(ctx) });
  flowCtx.state[AUTH_SPAN_KEY] = span;
}

/** Ends the authentication span, whatever the stage's outcome, with `frontmcp.auth.result`. */
export function onHttpDidAuthenticate(flowCtx: any): void {
  const span: Span | undefined = flowCtx.state?.[AUTH_SPAN_KEY];
  if (!span) return;
  flowCtx.state[AUTH_SPAN_KEY] = undefined;
  const error = flowCtx.state?.flowError;
  if (error) {
    setAuthResult(span, 'error');
    endFailedSpan(span, error);
    return;
  }
  setAuthResult(span, authResultOf(flowCtx.state?.verifyResult));
  endSpanOk(span);
}

// ─────────────────────────────────────────────────────────────────────────────
// Fetch Instrumentation (wraps ctx.fetch with OTel client spans)
// ─────────────────────────────────────────────────────────────────────────────

export function wrapContextFetch(options: TracingOptions, flowCtx: any): void {
  // Get the tool context from flow state
  const toolCtx = flowCtx.state?.toolContext ?? flowCtx.state?.toolCallContext;
  if (!toolCtx || typeof toolCtx.fetch !== 'function') return;

  const originalFetch = toolCtx.fetch.bind(toolCtx);
  const parentOTelCtx: OTelContext | undefined = flowCtx.state?.[SPAN_CTX_KEY];
  const injectsTracingHeaders = extractContext(flowCtx)?.config?.autoInjectTracingHeaders !== false;

  toolCtx.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const { url: requestUrl } = Object(input) as { url?: unknown };
    const url = typeof requestUrl === 'string' ? requestUrl : String(input);
    const redacted = redactedPartsOf(url);
    if (redacted.length > 0) (flowCtx.state[FETCH_REDACTED_KEY] ??= []).push(...redacted);
    const fetchSpan =
      options.fetchSpans === false
        ? undefined
        : startFetchSpan(getTracer(), {
            method: init?.method ?? (input instanceof Request ? input.method : 'GET'),
            url,
            parentContext: parentOTelCtx,
          }).span;
    // The service called joins the trace as a child of the span that called it
    const callingSpan: Span | undefined = fetchSpan ?? flowCtx.state?.[EXEC_SPAN_KEY] ?? flowCtx.state?.[SPAN_KEY];
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (injectsTracingHeaders && callingSpan && !headers.has('traceparent')) {
      headers.set('traceparent', traceparentOf(callingSpan));
    }

    try {
      const response: Response = await originalFetch(input, { ...init, headers });
      if (fetchSpan) {
        setFetchResponseStatus(fetchSpan, response.status);
        endSpanOk(fetchSpan);
      }
      return response;
    } catch (err) {
      if (fetchSpan) endSpanError(fetchSpan, err instanceof Error ? err : String(err), redacted);
      throw err;
    }
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Agent Metadata Enrichment
// ─────────────────────────────────────────────────────────────────────────────

export function onAgentDidExecuteEnrich(flowCtx: any): void {
  const agentSpan: Span | undefined = flowCtx.state?.[EXEC_SPAN_KEY];
  if (!agentSpan) return;

  // Extract execution metadata (iterations, duration) if available
  const meta = flowCtx.state?.executionMeta;
  if (meta) {
    if (typeof meta.iterations === 'number') {
      agentSpan.setAttribute(FrontMcpAttributes.AGENT_ITERATIONS, meta.iterations);
    }
    if (typeof meta.durationMs === 'number') {
      agentSpan.setAttribute(FrontMcpAttributes.AGENT_EXECUTION_DURATION_MS, meta.durationMs);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Hook Observation (requestLogs' hooks_triggered, tracing.hookSpans)
// ─────────────────────────────────────────────────────────────────────────────

/** Set on a request whose hooks this plugin already observes, so a request gets one observer from it. */
const OBSERVED_KEY = Symbol.for('frontmcp:observability:hook-observer');

export type { HookObserver };

/** Adds `observer` to the hook observers of the request the flow `flowCtx` serves, unless this plugin added one. */
export function installHookObserver(flowCtx: FlowContextLike, observer: HookObserver): void {
  const ctx = extractContext(flowCtx);
  if (!ctx?.get || !ctx.set || ctx.get(OBSERVED_KEY)) return;
  ctx.set(OBSERVED_KEY, true);
  addHookObserver({ get: (key) => ctx.get?.(key), set: (key, value) => ctx.set?.(key, value) }, observer);
}

/** Runs one hook inside a `hook <stage>` span, a child of its flow's span. `fail` and `abort` end it as an error; other control-flow signals end it OK. */
export async function runInHookSpan(
  flowCtx: any,
  hook: { flowName: string; stage: string; owner?: string },
  run: () => Promise<void>,
): Promise<void> {
  const ctx = extractContext(flowCtx);
  const { span } = startHookSpan(getTracer(), {
    ...hook,
    parentContext: flowCtx.state?.[SPAN_CTX_KEY] ?? (ctx && parentContextOf(ctx)),
  });
  try {
    await run();
    endSpanOk(span);
  } catch (error) {
    if (error instanceof FlowControl && error.type !== 'fail' && error.type !== 'abort') endSpanOk(span);
    else endFailedSpan(span, error);
    throw error;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Startup Report
// ─────────────────────────────────────────────────────────────────────────────

export function reportStartup(data: StartupTelemetryData): void {
  const tracer = getTracer();
  emitStartupReport(tracer, data);
}
