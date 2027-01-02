/**
 * JSON-RPC dispatch for protocol 2026-07-28.
 *
 * Reuses the SAME `createMcpHandlers` set every other transport uses, so tools,
 * resources, prompts and completions behave identically across revisions —
 * only the envelope differs. What this layer adds is the 2026-specific
 * behaviour: method admission (removed methods now 404), the MRTR exchange,
 * and result decoration.
 */
import { isAnonymousSubject, tenantOf } from '@frontmcp/auth';
import { safeParseInput, internalZ as z } from '@frontmcp/lazy-zod';
import {
  frameworkMcpError,
  MCP_20260728_ERROR_CODES,
  MCP_20260728_REMOVED_METHODS,
  PROTOCOL_2026_07_28,
  type Implementation,
} from '@frontmcp/protocol';
import { sha256Hex } from '@frontmcp/utils';

import { issuerTenantSubjectKey, resolveIssuer } from '../../common/utils/issuer-subject.utils';
import { lookupTool } from '../../common/utils/tool-lookup.utils';
import { type FrontMcpContext } from '../../context';
import { InvalidRequestParamsError, toMcpAnswer, type AnswerLogger } from '../../errors';
import {
  isInputRequired,
  isInterimSignal,
  isUploadRequired,
  MRTR_CAPABLE_METHODS,
  resultTextOf,
} from '../../errors/mcp-answer';
import { requestTextForLog } from '../../logger/request-text';
import { type Scope } from '../../scope';
import { type TaskRecord } from '../../task/task.types';
import { isToolHiddenFrom } from '../../tool/tool-call-gate';
import { buildScopedServerOptions } from '../build-scoped-server-options';
import { createMcpHandlers, methodOfSchema } from '../mcp-handlers';
import { type McpHandler, type McpHandlerOptions } from '../mcp-handlers/mcp-handlers.types';
import { mcpRequestSurface } from '../mcp-handlers/mcp-surface';
import { buildDiscoverResult } from './discover';
import { buildInputRequiredResult, buildUploadRequiredResult, MrtrExchange } from './mrtr';
import { type RequestNotificationSink } from './request-notifications';
import {
  computeRequestBinding,
  decodeRequestState,
  getRequestStateKeySource,
  type RequestStateBinding,
} from './request-state';
import { type JsonRpcErrorPayload } from './request-validation';
import { decorateResult, isShapedPerCaller, orderListResult, resolveCacheScope } from './result-decorator';
import {
  buildCreateTaskResult,
  clientSupportsTasks,
  dispatchTasksMethod,
  resolveTaskOwner,
  TASKS_EXTENSION_ID,
  TASKS_EXTENSION_METHODS,
  tasksExtensionRequired,
} from './tasks-extension';

export interface DispatchOptions {
  scope: Scope;
  /** The validated JSON-RPC request body. */
  body: Record<string, unknown>;
  /** Capabilities the client declared in this request's `_meta`. */
  clientCapabilities: Record<string, unknown>;
  /**
   * Whether the client declared 2026-07-28 itself (default `true`). `false` when the server served
   * an unversioned call under it, which `elicit()` answers as a legacy client's.
   */
  clientDeclaredRevision?: boolean;
  /** Ambient request context, used to carry the MRTR exchange to `elicit()`. */
  frontmcpContext?: FrontMcpContext;
  /** Auth info forwarded to the shared handlers. */
  authInfo?: Record<string, unknown>;
  /** True when the caller is unauthenticated, which makes results publicly cacheable. */
  isAnonymous: boolean;
  /** The caller's principal when the transport identifies it (stdio: the connection); it owns the caller's tasks. */
  transportPrincipal?: string;
  /** The request came over stdio, which has no MCP address: file targets must be absolute URLs. */
  viaStdio?: boolean;
  signal?: AbortSignal;
  /** Lazily composed instructions for `server/discover`, for the calling context. */
  composeInstructions?: McpHandlerOptions['composeInstructions'];
  /** Collects `notifications/message` + `notifications/progress` for this request. */
  notificationSink?: RequestNotificationSink;
  /** OpenTelemetry context echoed back on the result (SEP-414). */
  traceContext?: Record<string, string>;
  /** Refuse the method in place of running it; everything else of the answer is made as it is. */
  answerAsUnknown?: UnknownEntryAnswer;
  /** Set when no tool of the called name was known as the request arrived (see {@link LateHeaderCheck}). */
  lateHeaderCheck?: LateHeaderCheck;
}

/**
 * Compares a request's `Mcp-Param-*` headers with its arguments, by the input schema of a tool that only the call finds:
 * the app that has it could not be asked before.
 */
export type LateHeaderCheck = (inputSchema: Record<string, unknown> | null) => JsonRpcErrorPayload | undefined;

/** How a name the caller cannot use is answered in place of a header error: with `refusal`, else by its method. */
export interface UnknownEntryAnswer {
  refusal?: Error;
}

export type DispatchResult =
  { kind: 'result'; result: Record<string, unknown> } | { kind: 'error'; status: number; error: JsonRpcErrorPayload };

export { MRTR_CAPABLE_METHODS };

/**
 * Identify the caller for `requestState` binding: a signed-in caller by its token's issuer, tenant and subject together
 * (see {@link issuerTenantSubjectKey}).
 *
 * Falls back to a fixed anonymous marker rather than a random value: public
 * servers must still be able to redeem their own state on the retry, and there
 * is no principal to separate anonymous callers by. An anonymous caller's
 * client id (`anon:…`) is minted per request, so it is not a principal either.
 */
export function resolvePrincipal(authInfo: Record<string, unknown> | undefined): string {
  const clientId = authInfo?.['clientId'];
  if (!isAnonymousSubject(clientId)) {
    return issuerTenantSubjectKey(resolveIssuer(authInfo), tenantOf(authInfo), clientId as string);
  }

  const token = authInfo?.['token'];
  // Hash the WHOLE token. A prefix would collide: every HS256 JWT starts with
  // the same base64url-encoded header, so truncating would map all such callers
  // onto one principal and let them redeem each other's `requestState`.
  if (typeof token === 'string' && token.length > 0) return `tok:${sha256Hex(token)}`;

  return 'anonymous';
}

/**
 * Identify the caller for TASK ownership.
 *
 * Stricter than {@link resolvePrincipal}: a public-mode server mints an
 * anonymous bootstrap token per request, which is a fine binding for a
 * short-lived `requestState` but must NOT be mistaken for an identity that can
 * own a durable task. Anonymous callers resolve to `'anonymous'` so task
 * creation is refused rather than pooled across unrelated users. A signed-in
 * caller is its token's issuer, tenant and subject together (see {@link issuerTenantSubjectKey}),
 * so two issuers' or two tenants' users with the same subject own separate tasks.
 */
export function resolveTaskPrincipal(authInfo: Record<string, unknown> | undefined, isAnonymous = false): string {
  // A public-mode server mints an anonymous session — complete with a synthetic
  // subject — for every unauthenticated caller. That subject is fine for binding
  // a short-lived `requestState`, but treating it as a task OWNER would pool
  // unrelated anonymous users into one task namespace, so it is rejected here.
  if (isAnonymous) return 'anonymous';

  const clientId = authInfo?.['clientId'];
  if (typeof clientId !== 'string' || clientId.length === 0) return 'anonymous';
  return issuerTenantSubjectKey(resolveIssuer(authInfo), tenantOf(authInfo), clientId);
}

type TaskDecision =
  | { kind: 'skip' }
  | { kind: 'create'; owner: string }
  | { kind: 'refuse'; reason: string }
  | { kind: 'missing-extension'; reason: string };

/**
 * Decide whether this `tools/call` should be answered with a task handle.
 *
 * Three things must line up: the tool has to declare task support, the client
 * has to declare the extension, and the caller has to be identifiable (a task
 * outlives the request, and this revision has no session to scope it by).
 * Without one of them, a tool with `taskSupport: 'optional'` runs within the call.
 */
async function shouldCreateTask(params: {
  scope: Scope;
  method: string;
  params: Record<string, unknown>;
  clientCapabilities: Record<string, unknown>;
  taskPrincipal: string;
  ctx: Record<string, unknown>;
}): Promise<TaskDecision> {
  if (params.method !== 'tools/call') return { kind: 'skip' };

  const toolName = params.params['name'];
  if (typeof toolName !== 'string') return { kind: 'skip' };

  const tool = lookupTool(params.scope, toolName);
  // A tool the caller cannot call is answered as unknown by the tools/call gate; its task support must not leak first
  const { arguments: args, _meta: requestMeta } = params.params as Record<string, Record<string, unknown> | undefined>;
  if (await isToolHiddenFrom(params.scope, tool, { ctx: params.ctx, args, requestMeta })) return { kind: 'skip' };
  const taskSupport = tool?.metadata.execution?.taskSupport;
  if (taskSupport !== 'required' && taskSupport !== 'optional') return { kind: 'skip' };
  if (!params.scope.taskStore) {
    if (taskSupport === 'optional') return { kind: 'skip' };
    return { kind: 'refuse', reason: `Tool "${toolName}" runs as a background task, and this server runs none` };
  }

  if (!clientSupportsTasks(params.clientCapabilities)) {
    // A tool that can ONLY run as a task cannot serve a client that has no way
    // to poll for the outcome, so say so rather than silently blocking.
    if (taskSupport === 'required') {
      return {
        kind: 'missing-extension',
        reason: `Tool "${toolName}" runs as a task; declare the ${TASKS_EXTENSION_ID} extension in clientCapabilities`,
      };
    }
    return { kind: 'skip' };
  }

  const ownership = resolveTaskOwner(params.taskPrincipal, params.scope.metadata.info.name);
  if (!ownership.ok) {
    return taskSupport === 'required' ? { kind: 'refuse', reason: ownership.reason } : { kind: 'skip' };
  }

  return { kind: 'create', owner: ownership.owner };
}

/**
 * Re-run a task that `tasks/update` moved back to `working`.
 *
 * The accumulated `inputResponses` are replayed into the tool through a fresh
 * MRTR exchange, so a tool that asked for input resolves it inline this time —
 * exactly the replay model the request-scoped MRTR path uses.
 */
async function resumeTask(params: {
  scope: Scope;
  record: TaskRecord;
  authInfo: Record<string, unknown>;
  clientCapabilities: Record<string, unknown>;
  frontmcpContext?: FrontMcpContext;
  /** Whether the `tasks/update` that resumes the task declared the 2026-07-28 revision itself. */
  clientDeclaredRevision?: boolean;
}): Promise<void> {
  const { scope, record, authInfo, clientCapabilities, frontmcpContext, clientDeclaredRevision } = params;
  const registry = scope.tasks;
  const runner = registry?.runner;
  if (!runner) {
    scope.logger.warn('mcp-20260728: cannot resume task, no runner configured', { taskId: record.taskId });
    return;
  }

  // The resumed run needs its own MRTR exchange, seeded with everything the
  // client has answered so far. Without it `elicit()` would fall through to the
  // legacy fallback path and ask again instead of consuming the answer that
  // `tasks/update` just supplied.
  frontmcpContext?.setMrtrExchange(
    new MrtrExchange({
      carriedResponses: record.inputResponses ?? {},
      carriedValues: record.carriedValues,
      clientCapabilities,
      // A caller that never declared the revision is refused an elicitation as a legacy caller is.
      clientDeclaredRevision,
      binding: {
        principal: resolveTaskPrincipal(authInfo),
        binding: computeRequestBinding('tasks/resume', { name: record.taskId }),
      },
    }),
  );

  await runner.run(record, {
    cleanedRequestParams: record.request.params,
    ctx: { authInfo },
  });
}

/** `inputResponses` arrives only on 2026-07-28 requests, so no upstream request schema checks it. */
const MRTR_PARAMS_SCHEMA = z.object({
  params: z.object({ inputResponses: z.record(z.string(), z.record(z.string(), z.unknown())).optional() }).optional(),
});

/** What a request gets wrong for its method, or `undefined` when it fits the handler's request schema, if it has one. */
function invalidParamsOf(
  schema: McpHandler['requestSchema'] | undefined,
  body: Record<string, unknown>,
): InvalidRequestParamsError | undefined {
  const issues = [...(schema ? [schema] : []), MRTR_PARAMS_SCHEMA]
    .map((each) => safeParseInput<unknown>(each, body))
    .flatMap((parsed) => (parsed.success ? [] : parsed.error.issues));
  if (issues.length === 0) return undefined;
  const problems = issues.map(({ path, message }) => (path.length > 0 ? `${path.join('.')}: ${message}` : message));
  return new InvalidRequestParamsError(`Invalid params: ${problems.join('; ')}`, issues);
}

/**
 * Map a thrown error onto a JSON-RPC error payload: the answer `toMcpAnswer` gives it on protocol 2026-07-28, where a
 * missing resource is `-32602` (the shared handlers raise `-32002` for 2025-era sessions) and a missing client
 * capability is `-32021` with HTTP 400.
 */
export function toJsonRpcError(
  error: unknown,
  method = 'unknown',
  logger?: AnswerLogger,
): { status: number; error: JsonRpcErrorPayload } {
  const answer = toMcpAnswer(error, { method, protocolVersion: PROTOCOL_2026_07_28, ...(logger ? { logger } : {}) });
  if (answer.outcome === 'protocol') {
    return { status: answer.httpStatus, error: answer.jsonRpc as JsonRpcErrorPayload };
  }
  if (answer.outcome === 'result') {
    // Only tools/call answers with a result, and its handler returns it rather than throwing it
    return {
      status: 200,
      error: { code: -32603, message: resultTextOf(answer.result), data: answer.result._meta },
    };
  }
  return { status: 200, error: { code: -32603, message: answer.signal.message } };
}

/**
 * Dispatch one 2026-07-28 JSON-RPC request.
 *
 * `subscriptions/listen` is NOT handled here — it needs to own the HTTP
 * response as a stream, so the flow handles it before calling in.
 */
export async function dispatch20260728(options: DispatchOptions): Promise<DispatchResult> {
  const {
    scope,
    body,
    clientCapabilities,
    clientDeclaredRevision,
    frontmcpContext,
    authInfo,
    isAnonymous,
    transportPrincipal,
    viaStdio,
    signal,
    composeInstructions,
    notificationSink,
    traceContext,
    answerAsUnknown,
    lateHeaderCheck,
  } = options;

  const method = body['method'] as string;
  const taskPrincipal = transportPrincipal ?? resolveTaskPrincipal(authInfo, isAnonymous);
  const params = (body['params'] as Record<string, unknown> | undefined) ?? {};
  const serverInfo = scope.metadata.info as Implementation;
  const isShaped = isShapedPerCaller(scope, method);
  const decorate = (raw: Record<string, unknown>): Record<string, unknown> =>
    decorateResult(orderListResult(method, raw), {
      method,
      serverInfo,
      // Read again once the answer is built: a call may load a lazy app, whose hooks then shape its answer
      cacheScope: resolveCacheScope(isAnonymous, isShaped || isShapedPerCaller(scope, method)),
      traceContext,
    });

  if ((MCP_20260728_REMOVED_METHODS as readonly string[]).includes(method)) {
    return {
      kind: 'error',
      status: 404,
      error: { code: -32601, message: `Method not found: ${method} was removed in protocol 2026-07-28` },
    };
  }

  // ── io.modelcontextprotocol/tasks extension ────────────────────────────────
  if (TASKS_EXTENSION_METHODS.includes(method)) {
    // A server without background tasks does not offer the extension
    if (!scope.taskStore) {
      return { kind: 'error', status: 404, error: { code: -32601, message: `Method not found: ${method}` } };
    }
    if (!clientSupportsTasks(clientCapabilities)) {
      return {
        kind: 'error',
        status: 400,
        error: tasksExtensionRequired(`${method} requires the ${TASKS_EXTENSION_ID} extension`),
      };
    }

    const ownership = resolveTaskOwner(taskPrincipal, scope.metadata.info.name);
    if (!ownership.ok) {
      return { kind: 'error', status: 200, error: { code: -32602, message: ownership.reason } };
    }

    // `tasks/update` carries answers as the retry of a call does
    const invalidAnswers = invalidParamsOf(undefined, body);
    if (invalidAnswers) return { kind: 'error', ...toJsonRpcError(invalidAnswers, method, scope.logger) };

    const outcome = await dispatchTasksMethod({
      scope,
      method,
      params,
      owner: ownership.owner,
      authInfo: authInfo ?? {},
      resume: (record) =>
        resumeTask({
          scope,
          record,
          authInfo: authInfo ?? {},
          clientCapabilities,
          frontmcpContext,
          clientDeclaredRevision,
        }),
    });

    return outcome.kind === 'result' ? { kind: 'result', result: decorate(outcome.result) } : outcome;
  }

  if (method === 'server/discover') {
    const instructions = await composeInstructions?.({ authInfo });
    return {
      kind: 'result',
      result: decorate(buildDiscoverResult(scope, instructions, { viaStdio }) as Record<string, unknown>),
    };
  }

  // `initialize`, the only reader of `serverOptions.instructions`, was removed in this revision.
  const serverOptions = buildScopedServerOptions(scope);
  const handlers = createMcpHandlers({ scope, serverOptions, composeInstructions });

  const handler = handlers.find((entry) => methodOfSchema(entry.requestSchema) === method);
  if (!handler) {
    return { kind: 'error', status: 404, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  const invalidParams = invalidParamsOf(handler.requestSchema, body);
  if (invalidParams) {
    return { kind: 'error', ...toJsonRpcError(invalidParams, method, scope.logger) };
  }

  // Every request carries its own MRTR exchange: capabilities are per-request in
  // this revision, so an exchange must never outlive the request that made it.
  //
  // `requestState` is attacker-controlled — it round-trips through the client —
  // so it is verified against the caller's principal and this exact request
  // before its contents are trusted. A blob that fails verification is treated
  // as "no prior answers", which restarts the exchange rather than failing a
  // caller whose state merely expired.
  const binding: RequestStateBinding = {
    // With the server's name: servers that share a secret do not redeem each other's state
    principal: JSON.stringify([scope.metadata.info.name, resolvePrincipal(authInfo)]),
    binding: computeRequestBinding(method, params),
  };
  const carried = decodeRequestState(params['requestState'], binding);
  if (!carried.ok && carried.reason !== 'absent') {
    // Under a per-process key a round answered on another instance (or before a
    // restart) always fails here, which the client sees only as a repeated question.
    const hint =
      carried.reason === 'bad-signature' && getRequestStateKeySource() === 'per-process'
        ? 'requestState is signed with a per-process key; set VAULT_SECRET (or a JWT_SECRET of 32 bytes) to the ' +
          'same value on every instance so a round can land on any of them'
        : undefined;
    scope.logger.warn('mcp-20260728: rejected requestState', {
      method: requestTextForLog(method),
      reason: carried.reason,
      ...(hint && { hint }),
    });
  }

  const exchange = new MrtrExchange({
    inputResponses: params['inputResponses'] as Record<string, Record<string, unknown>> | undefined,
    carriedResponses: carried.ok ? carried.responses : {},
    carriedValues: carried.ok ? carried.carried : undefined,
    clientCapabilities,
    binding,
    clientDeclaredRevision,
    ...(typeof params['requestState'] === 'string' && {
      receivedRequestState: {
        value: params['requestState'],
        ...(!carried.ok && carried.reason !== 'absent' && { rejection: carried.reason }),
      },
    }),
  });
  frontmcpContext?.setMrtrExchange(exchange);
  if (notificationSink) frontmcpContext?.setRequestNotificationSink(notificationSink);

  // Tasks are no longer opted into per request (`params.task` is gone). A server
  // MAY hand back a task handle whenever the work is long-running, gated only on
  // the CLIENT declaring the extension. Reuse the existing task-creation stage by
  // supplying the augmentation it still keys off internally.
  const taskDecision = await shouldCreateTask({
    scope,
    method,
    params,
    clientCapabilities,
    taskPrincipal,
    ctx: { authInfo, surface: mcpRequestSurface(scope) },
  });
  // The spec's MUST for a request that needs a client capability the client did not declare: -32021, HTTP 400
  if (taskDecision.kind === 'missing-extension') {
    return {
      kind: 'error',
      status: 400,
      error: {
        code: MCP_20260728_ERROR_CODES.missingRequiredClientCapability,
        message: taskDecision.reason,
        data: {
          code: 'MISSING_REQUIRED_CLIENT_CAPABILITY',
          requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } },
        },
      },
    };
  }
  if (taskDecision.kind === 'refuse') {
    return { kind: 'error', status: 200, error: { code: -32602, message: taskDecision.reason } };
  }

  // Only the decision above makes a task; a `task` parameter of the client asks for nothing in this revision
  const dispatchBody = { ...body, params: { ...params, task: taskDecision.kind === 'create' ? {} : undefined } };

  const ctx = {
    signal: signal ?? new AbortController().signal,
    // The revision every shared handler answers its errors for (see toMcpAnswer)
    protocolVersion: PROTOCOL_2026_07_28,
    // What the client can take and how to ask it for input, for an error the user must act on (see answerClientOf)
    mrtrExchange: exchange,
    viaStdio: viaStdio === true,
    requestId: body['id'] as string | number,
    authInfo,
    ...(lateHeaderCheck && { lateHeaderCheck }),
    // Tasks outlive the request, so they are stored under the caller's stable
    // principal rather than a per-request identifier that would never be found
    // again by `tasks/get`. It is no session: nothing of the call may take it for one.
    ...(taskDecision.kind === 'create' && { taskOwner: taskDecision.owner }),
    sendNotification: async () => undefined,
    sendRequest: async () => {
      // 2026-07-28 removed the server→client request direction outright. A
      // handler reaching for it is a bug, not a transport limitation.
      throw frameworkMcpError(-32603, 'Server-initiated requests were removed in protocol 2026-07-28; use MRTR');
    },
  };

  try {
    if (answerAsUnknown?.refusal) throw answerAsUnknown.refusal;
    const raw = (await handler.handler(dispatchBody as never, ctx as never)) as Record<string, unknown>;

    // The shared stage answers with a 2025-shaped `{ task }` result; project it
    // onto this revision's `resultType: "task"` envelope.
    if (taskDecision.kind === 'create' && raw['task']) {
      const created = await scope.taskStore?.get((raw['task'] as { taskId: string }).taskId, taskDecision.owner);
      if (created) return { kind: 'result', result: decorate(buildCreateTaskResult(created)) };
    }

    await exchange.end();
    return { kind: 'result', result: decorate(raw) };
  } catch (error) {
    // The calls still at work beside the one that asked: what they carry is in the answer
    if (isInterimSignal(error)) await error.settle?.();
    await exchange.end();
    if (isUploadRequired(error)) {
      return method === 'tools/call'
        ? { kind: 'result', result: decorate(buildUploadRequiredResult(error)) }
        : {
            kind: 'error',
            status: 200,
            error: { code: -32603, message: `Internal error: ${method} cannot ask for uploads` },
          };
    }
    if (isInputRequired(error)) {
      // The spec restricts interim results to prompts/get, resources/read and
      // tools/call. Anywhere else an `input_required` result would be a protocol
      // violation the client is not expecting, so surface it as a server error
      // instead of emitting a response no conforming client can act on.
      if (!(MRTR_CAPABLE_METHODS as readonly string[]).includes(method)) {
        return {
          kind: 'error',
          status: 200,
          error: {
            code: -32603,
            message: `Internal error: ${method} cannot return an input_required result under protocol 2026-07-28`,
          },
        };
      }
      return { kind: 'result', result: decorate(buildInputRequiredResult(error)) };
    }
    const mapped = toJsonRpcError(error, method, scope.logger);
    return { kind: 'error', status: mapped.status, error: mapped.error };
  }
}
