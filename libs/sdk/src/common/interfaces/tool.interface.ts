import { type FrontMcpFetchInit } from '@frontmcp/auth';
import { type FuncType, type Type } from '@frontmcp/di';
import { type ZodType } from '@frontmcp/lazy-zod';
import { type LoggingLevel } from '@frontmcp/protocol';

import { type ElicitOptions, type ElicitResult } from '../../elicitation/elicitation.types';
import {
  performElicit,
  performListRoots,
  performSample,
  type ElicitContentOf,
  type ElicitFormSchema,
  type Root,
  type SampleOptions,
  type SampleResult,
} from '../../elicitation/helpers';
import { NO_FILES } from '../../files/no-files';
import type { ToolFiles } from '../../files/tool-files.types';
import type { AIPlatformType, ClientInfo } from '../../notification';
import { requestConnectionOf } from '../../notification/request-connection';
import { type ToolInputOf, type ToolOutputOf } from '../decorators';
import { type ToolInputType, type ToolMetadata, type ToolOutputType } from '../metadata';
import { type ToolEsmTargetRecord, type ToolRemoteRecord } from '../records/tool.record';
import { ExecutionContextBase, type ExecutionContextBaseArgs } from './execution-context.interface';
import { FlowControl } from './flow.interface';

export type ToolType<T = unknown> = Type<T> | FuncType<T> | string | ToolEsmTargetRecord | ToolRemoteRecord;

type HistoryEntry<T> = {
  at: number;
  stage?: string;
  value: T | undefined;
  note?: string;
};

export type ToolCtorArgs<In> = ExecutionContextBaseArgs & {
  metadata: ToolMetadata;
  input: In;
  /** Progress token from the request's _meta, used for progress notifications */
  progressToken?: string | number;
  /**
   * AbortSignal that fires when the enclosing request is cancelled (including
   * `tasks/cancel` for task-augmented calls, MCP 2025-11-25 tasks spec).
   */
  signal?: AbortSignal;
};

export abstract class ToolContext<
  InSchema extends ToolInputType = ToolInputType,
  OutSchema extends ToolOutputType = ToolOutputType,
  In = ToolInputOf<{ inputSchema: InSchema }>,
  Out = ToolOutputOf<{ outputSchema: OutSchema }>,
> extends ExecutionContextBase<Out> {
  protected readonly toolId: string;
  protected readonly toolName: string;
  readonly metadata: ToolMetadata;

  // ---- Internal fields for fallback elicitation support
  /** @internal Tool name for fallback elicitation - set by CallToolFlow */
  _toolNameInternal?: string;
  /** @internal Tool input for fallback elicitation - set by CallToolFlow */
  _toolInputInternal?: unknown;
  /** @internal JSON-RPC id of the tools/call request - set by CallToolFlow, for flows the call is handed on to */
  _jsonRpcRequestIdInternal?: string | number;
  /** @internal Set by CallToolFlow: records the value `respond()` ends the call with as the tool's output */
  _onRespondInternal?: (value: Out) => void;
  /** @internal Set by CallToolFlow: the dispatcher's `onRecordsChanged`, which validates and counts each report */
  declare _onRecordsChangedInternal?: (count: number) => void;
  /** @internal Set by CallToolFlow in the run of a task: writes the progress to the task's status message */
  declare _onTaskProgressInternal?: (progress: number, total?: number, message?: string) => void;
  /** @internal Set by CallToolFlow: the call's files, when the server has the files extension on */
  declare _filesInternal?: ToolFiles;

  // ---- INPUT storages (backing fields)
  private _rawInput?: Partial<In> | any;
  private _input?: In;

  // ---- OUTPUT storages (backing fields)
  private _outputDraft?: Partial<Out> | any;
  private _output?: Out;

  // ---- histories
  private readonly _inputHistory: HistoryEntry<In>[] = [];
  private readonly _outputHistory: HistoryEntry<Out>[] = [];

  // ---- Progress token from request's _meta (for progress notifications)
  private readonly _progressToken?: string | number;

  /**
   * AbortSignal exposed to tool authors. Fires when the request is cancelled
   * (including `tasks/cancel` for a task-augmented call) and when the tool's
   * execution timeout passes. Pass it to `fetch` and other cancellable work so
   * a timed-out call stops instead of running on.
   */
  declare readonly signal?: AbortSignal;

  /**
   * This call's idempotency key: the same each time the call is sent again, another for every other call. A client
   * sends it in the request's `_meta['frontmcp/idempotency-key']`; FrontMCP sets it for the calls it makes again itself
   * (a CodeCall script's call, from the run and the call's position; a task's run, from the task id; the re-run after
   * an elicitation answer, from the first try), and `this.callTool(name, args, { idempotencyKey })` passes one on.
   * Undefined when none was sent. Pass it to the system the tool writes to, the way payment APIs take an
   * `Idempotency-Key`; or set `idempotent` on the tool, and FrontMCP replays the stored result for a repeated key.
   *
   * @example
   * ```typescript
   * async execute(input: Input): Promise<Output> {
   *   return payments.charge(input, { idempotencyKey: this.idempotencyKey });
   * }
   * ```
   */
  declare idempotencyKey?: string;

  constructor(args: ToolCtorArgs<In>) {
    const { metadata, input, providers, logger, progressToken, signal } = args;
    super({
      providers,
      logger: logger.child(`tool:${metadata.id ?? metadata.name}`),
      authInfo: args.authInfo,
      signal,
    });
    this.toolName = metadata.name;
    this.toolId = metadata.id ?? metadata.name;
    this.metadata = metadata;
    this._input = input;
    this._progressToken = progressToken;
  }

  /** @internal The request's progress token, for flows the call is handed on to (the agent tool). */
  get _progressTokenInternal(): string | number | undefined {
    return this._progressToken;
  }

  abstract execute(input: In): Promise<Out>;

  /**
   * Like {@link ExecutionContextBase.fetch}, and also aborted with {@link signal}, so a
   * cancelled or timed-out call stops its outbound requests.
   */
  override fetch(input: RequestInfo | URL, init?: FrontMcpFetchInit | RequestInit): Promise<Response> {
    const context = this.fetchContext(init);
    if (context && this.signal) return context.fetch(input, init, this.signal);
    return super.fetch(input, init);
  }

  /**
   * The files of the MCP files extension (`@FrontMcp({ files })`): the checked bytes of the call's `fileInput()`
   * arguments, and the files the result offers for download.
   *
   * @example
   * ```typescript
   * async execute({ file }: Input) {
   *   const pdf = await this.files.get(file).bytes();
   *   await this.files.offer({ name: 'summary.txt', mimeType: 'text/plain', data: summarize(pdf) });
   *   return 'Summarized the PDF; the summary is attached.';
   * }
   * ```
   */
  get files(): ToolFiles {
    return this._filesInternal ?? NO_FILES;
  }

  public get input(): In {
    return this._input as In;
  }

  public set input(v: In | undefined) {
    this._input = v;
    this._inputHistory.push({
      at: Date.now(),
      stage: this.activeStage,
      value: v,
    });
  }

  public get inputHistory(): ReadonlyArray<HistoryEntry<In>> {
    return this._inputHistory;
  }

  public get output(): Out | undefined {
    return this._output;
  }

  public set output(v: Out | undefined) {
    this._output = v;
    this._outputHistory.push({ at: Date.now(), stage: this.activeStage, value: v });
  }

  public get outputHistory(): ReadonlyArray<HistoryEntry<Out>> {
    return this._outputHistory;
  }

  /**
   * End the call with `value` as the tool's output, as if `execute()` returned it: it is checked
   * against `outputSchema` and sent as `content` and `structuredContent`. A hook that calls it
   * (`ctx.state.toolContext.respond(value)`) answers for the tool, which then does not run.
   * To send a whole `CallToolResult` you built, pass one with a `content` array: it is sent as it is.
   *
   * @param value - The tool's output
   */
  respond(value: Out): never {
    this.output = value;
    this._onRespondInternal?.(value);
    FlowControl.respond<Out>(value);
  }

  // ============================================
  // Notification Methods
  // ============================================

  /**
   * Send a notification message to the current session.
   * Uses 'notifications/message' per MCP 2025-11-25 spec, on the call's own response stream,
   * so the client has it before the call's result.
   *
   * @param message - The notification message (string) or structured data (object)
   * @param level - One of the eight MCP log levels, 'debug' through 'emergency' (default: 'info')
   * @returns true if the notification was sent; false without a session, or below the level the client asked for
   *
   * @example
   * ```typescript
   * async execute(input: Input): Promise<Output> {
   *   await this.notify('Starting processing...', 'info');
   *   await this.notify({ step: 1, total: 5, status: 'in_progress' });
   *   // ... processing
   *   await this.notify('Processing complete', 'info');
   *   return result;
   * }
   * ```
   */
  async notify(message: string | Record<string, unknown>, level: LoggingLevel = 'info'): Promise<boolean> {
    const data = typeof message === 'string' ? { message } : message;

    // Protocol 2026-07-28: log messages ride this request's own response
    // stream, gated on the per-request `logLevel` the client opted in with.
    // There is no session to address, so this must be checked before the
    // session lookup below.
    const sink = this.tryGetContext()?.getRequestNotificationSink?.();
    if (sink) return sink.log(level, this.toolName, data);

    const sessionId = this.authInfo.sessionId;
    if (!sessionId) {
      this.logger.warn('Cannot send notification: no session ID');
      return false;
    }

    return this.scope.notifications.sendLogMessageToSession(
      sessionId,
      level,
      this.toolName,
      data,
      this._jsonRpcRequestIdInternal,
      requestConnectionOf(this.authInfo),
    );
  }

  /**
   * Send a progress notification to the current session.
   * Uses 'notifications/progress' per MCP 2025-11-25 spec, on the call's own response stream,
   * so the client has it before the call's result.
   *
   * Only works if the client requested progress updates by including a
   * progressToken in the request's _meta field. If no progressToken was
   * provided, this method logs a debug message and returns false.
   *
   * In a background task the client reads the latest progress in the task's `statusMessage` too, such as
   * `5 of 30: reading page 5`, written every 2 seconds at most and without a progressToken.
   *
   * @param progress - Current progress value (should increase monotonically)
   * @param total - Total progress value (optional)
   * @param message - Progress message (optional)
   * @returns true if the notification was sent or the task takes the progress, false if no progressToken or session
   *
   * @example
   * ```typescript
   * async execute(input: Input): Promise<Output> {
   *   const items = input.items;
   *   for (let i = 0; i < items.length; i++) {
   *     await this.progress(i + 1, items.length, `Processing item ${i + 1}`);
   *     await processItem(items[i]);
   *   }
   *   return { processed: items.length };
   * }
   * ```
   */
  async progress(progress: number, total?: number, message?: string): Promise<boolean> {
    const isTask = this._onTaskProgressInternal !== undefined;
    this._onTaskProgressInternal?.(progress, total, message);
    // Protocol 2026-07-28: progress rides this request's own response stream.
    // The sink owns the progressToken check, so it is consulted before the
    // session-oriented path below.
    const sink = this.tryGetContext()?.getRequestNotificationSink?.();
    if (sink) return sink.progress(progress, total, message) || isTask;

    if (this._progressToken === undefined) {
      this.logger.debug('Cannot send progress: no progressToken in request');
      return isTask;
    }

    const sessionId = this.authInfo.sessionId;
    if (!sessionId) {
      this.logger.warn('Cannot send progress: no session ID');
      return isTask;
    }

    const sent = this.scope.notifications.sendProgressNotification(
      sessionId,
      this._progressToken,
      progress,
      total,
      message,
      this._jsonRpcRequestIdInternal,
      requestConnectionOf(this.authInfo),
    );
    return sent || isTask;
  }

  /**
   * Notify subscribed clients that a resource's contents changed.
   *
   * Sends `notifications/resources/updated` to every session subscribed to `uri`
   * (via `resources/subscribe`) and to every MCP 2026-07-28 `subscriptions/listen`
   * stream subscribed to it; a no-op for callers that aren't subscribed. Call this
   * when a tool mutates state that backs a `@Resource` so subscribers re-fetch.
   *
   * @param uri - The URI of the resource whose contents changed.
   *
   * @example
   * ```typescript
   * async execute(input: Input): Promise<Output> {
   *   await this.saveNote(input);
   *   this.notifyResourceUpdated(`notes://${input.id}`);
   *   return { ok: true };
   * }
   * ```
   */
  notifyResourceUpdated(uri: string): void {
    this.scope.resources.notifyContentChanged(uri);
  }

  /**
   * Notify all connected clients that the set of available resources changed.
   *
   * Broadcasts `notifications/resources/list_changed` so clients re-run
   * `resources/list`. Call this when a tool adds or removes resources at runtime.
   */
  notifyResourceListChanged(): void {
    this.scope.notifications.announceResourceListChange();
  }

  /** Adds `count` records this call changed for the in-process dispatcher that counts them (CodeCall's budgets). */
  reportRecordsChanged(count: number): void {
    this._onRecordsChangedInternal?.(count);
  }

  // ============================================
  // Elicitation API
  // ============================================

  /**
   * Request interactive input from the user during tool execution.
   *
   * Sends an elicitation request to the client for user input. The client
   * presents the message and a form (or URL) to collect user response.
   *
   * Only one elicit per session is allowed. A new elicit will cancel any pending one.
   * On timeout, an ElicitationTimeoutError is thrown to kill tool execution.
   *
   * For clients that don't support elicitation, the framework automatically handles
   * the fallback flow using the sendElicitationResult tool.
   *
   * @param message - Prompt message to display to user
   * @param requestedSchema - Zod schema defining expected input structure
   * @param options - Mode ('form'|'url'), ttl (default 5min), elicitationId (for URL mode)
   * @returns ElicitResult with status and typed content
   * @throws ElicitationNotSupportedError if client doesn't support elicitation and no fallback available
   * @throws ElicitationFallbackRequired (internal) triggers fallback flow for non-supporting clients
   * @throws ElicitationTimeoutError if request times out (kills execution)
   * @throws McpError of `@frontmcp/protocol`, with the client's code, if the client answers with another error
   *
   * @example
   * ```typescript
   * async execute(input: Input): Promise<Output> {
   *   const result = await this.elicit('Confirm action?', z.object({
   *     confirmed: z.boolean(),
   *     reason: z.string().optional()
   *   }));
   *
   *   if (result.status !== 'accept') {
   *     return { cancelled: true };
   *   }
   *   // result.content is typed { confirmed: boolean, reason?: string }
   *   return { confirmed: result.content!.confirmed };
   * }
   * ```
   */
  protected async elicit<S extends ElicitFormSchema>(
    message: string,
    requestedSchema: S,
    options?: ElicitOptions,
  ): Promise<ElicitResult<ElicitContentOf<S>>> {
    return performElicit(
      {
        sessionId: this.context.sessionId,
        getClientCapabilities: (sid) => this.scope.notifications.getClientCapabilities(sid, this.authInfo),
        tryGetContext: () => this.tryGetContext(),
        entryName: this._toolNameInternal ?? this.toolName,
        entryInput: this._toolInputInternal ?? this.input,
        elicitationEnabled: this.scope.metadata.elicitation?.enabled === true,
        questions: this.scope.persistentQuestions,
        signal: this.signal,
        logger: this.logger,
      },
      message,
      requestedSchema,
      options,
    );
  }

  /**
   * Ask the client's LLM to complete a conversation (`sampling/createMessage`).
   *
   * Travels via Multi Round-Trip Requests, so the first call answers the
   * caller's `tools/call` with an `InputRequiredResult` and the tool re-runs
   * once the client supplies the completion.
   *
   * Requires protocol 2026-07-28 and a client declaring the `sampling`
   * capability.
   *
   * @deprecated Sampling is deprecated as of protocol 2026-07-28 (SEP-2577).
   * Prefer integrating with an LLM provider API directly.
   *
   * @example
   * ```ts
   * const reply = await this.sample({
   *   messages: [{ role: 'user', content: { type: 'text', text: 'Summarize this.' } }],
   *   maxTokens: 200,
   * });
   * ```
   */
  protected async sample(options: SampleOptions): Promise<SampleResult> {
    const entryName = this._toolNameInternal ?? this.toolName;
    return performSample(this.tryGetContext(), options, { entryName, logger: this.logger });
  }

  /**
   * Ask the client which filesystem roots it exposes (`roots/list`).
   *
   * Travels via Multi Round-Trip Requests, like {@link sample}. Requires
   * protocol 2026-07-28 and a client declaring the `roots` capability.
   *
   * @deprecated Roots is deprecated as of protocol 2026-07-28 (SEP-2577).
   * Prefer passing directories via tool parameters or server configuration.
   */
  protected async listRoots(): Promise<Root[]> {
    return performListRoots(this.tryGetContext());
  }

  // ============================================
  // Platform Detection API
  // ============================================

  /**
   * Get the detected AI platform type for the current session.
   * This is auto-detected from the client info during MCP initialization.
   *
   * Use this to customize tool responses (e.g., UI format) based on the calling platform.
   *
   * @returns The detected platform type, or 'unknown' if not detected
   * @example
   * ```typescript
   * async execute(input: Input): Promise<Output> {
   *   const platform = this.platform;
   *   if (platform === 'openai') {
   *     // Return OpenAI-specific response format
   *   }
   *   // ...
   * }
   * ```
   */
  get platform(): AIPlatformType {
    // First check sessionIdPayload (detected from user-agent during session creation)
    const payloadPlatform = this.authInfo.sessionIdPayload?.platformType;
    if (payloadPlatform && payloadPlatform !== 'unknown') {
      return payloadPlatform;
    }

    const requestPlatform = this.tryGetContext()?.platformType;
    if (requestPlatform && requestPlatform !== 'unknown') {
      return requestPlatform;
    }

    // Fall back to notification service (detected from MCP clientInfo during initialize)
    const sessionId = this.authInfo.sessionId;
    if (!sessionId) {
      return 'unknown';
    }
    return this.scope.notifications.getPlatformType(sessionId, this.authInfo);
  }

  /**
   * Get the client info (name and version) for the current session.
   * This is captured from the MCP initialize request.
   *
   * @returns The client info, or undefined if not available
   * @example
   * ```typescript
   * async execute(input: Input): Promise<Output> {
   *   const client = this.clientInfo;
   *   console.log(`Called by: ${client?.name} v${client?.version}`);
   *   // ...
   * }
   * ```
   */
  get clientInfo(): ClientInfo | undefined {
    const requestClientInfo = this.tryGetContext()?.clientInfo;
    if (requestClientInfo) {
      return requestClientInfo;
    }
    const sessionId = this.authInfo.sessionId;
    if (!sessionId) {
      return undefined;
    }
    return this.scope.notifications.getClientInfo(sessionId, this.authInfo);
  }
}
