import { type ZodType } from '@frontmcp/lazy-zod';

import { withProviderToolNames } from '../../agent/adapters/provider-tool-names.adapter';
import {
  AgentExecutionLoop,
  type AgentExecutionResult,
  type AgentStreamEvent,
  type ToolExecutor,
} from '../../agent/agent-execution-loop';
import { type FrontMcpContext } from '../../context/frontmcp-context';
import { FrontMcpContextStorage } from '../../context/frontmcp-context-storage';
import { type ElicitOptions, type ElicitResult } from '../../elicitation/elicitation.types';
import { performElicit } from '../../elicitation/helpers';
import { AgentMethodNotAvailableError, toMcpError } from '../../errors';
import type { AIPlatformType, ClientInfo, McpLoggingLevel } from '../../notification';
import { requestConnectionOf } from '../../notification/request-connection';
import { type CallSurface } from '../availability';
import { type AgentInputOf, type AgentOutputOf } from '../decorators';
import { type ScopeEntry } from '../entries';
import type { AgentMetadata, AgentType, ToolInputType, ToolOutputType } from '../metadata';
import { lookupTool, type ToolLookupScope } from '../utils/tool-lookup.utils';
import { ExecutionContextBase, type ExecutionContextBaseArgs } from './execution-context.interface';
import { FlowControl } from './flow.interface';
import { type ProviderRegistryInterface } from './internal';
import {
  type AgentCompletion,
  type AgentCompletionChunk,
  type AgentCompletionOptions,
  type AgentLlmAdapter,
  type AgentPrompt,
  type AgentToolCall,
  type AgentToolDefinition,
} from './llm-adapter.interface';

// Re-export AgentType for convenience (defined in agent.metadata.ts)
export type { AgentType };

// ============================================================================
// Agent Context Arguments
// ============================================================================

/**
 * History entry for tracking input/output changes during execution.
 */
type HistoryEntry<T> = {
  at: number;
  stage?: string;
  value: T | undefined;
  note?: string;
};

/**
 * Calls another agent by id and returns its output; what `AgentContext.invokeAgent()` runs.
 */
export type AgentInvoker = (agentId: string, input: unknown) => Promise<unknown>;

/**
 * Constructor arguments for AgentContext.
 */
export type AgentCtorArgs<In> = ExecutionContextBaseArgs & {
  metadata: AgentMetadata;
  input: In;
  llmAdapter: AgentLlmAdapter;
  agentScope?: ProviderRegistryInterface;
  /** Tool definitions available to this agent */
  toolDefinitions?: AgentToolDefinition[];
  /** Function to execute tools - provided by AgentInstance */
  toolExecutor?: ToolExecutor;
  /** Function to call another agent (`invokeAgent()`) - provided by AgentInstance */
  agentInvoker?: AgentInvoker;
  /** The agent's private scope: `callTool()` reaches its own tools and nested agents there */
  privateScope?: AgentPrivateScope;
  /** Progress token from the request's _meta, used for progress notifications */
  progressToken?: string | number;
};

/** The agent's private scope as `AgentContext.callTool()` uses it: its tools, and the flows that run them. */
export type AgentPrivateScope = Pick<ScopeEntry, 'tools' | 'runFlow'>;

// ============================================================================
// Agent Context Base Class
// ============================================================================

/**
 * Abstract base class for agent execution contexts.
 *
 * Agents are autonomous units with their own LLM provider, isolated scope,
 * and the ability to be invoked as tools by other agents or the parent app.
 *
 * Override the protected methods to customize agent behavior:
 * - `completion()` - Override for custom LLM completion logic
 * - `streamCompletion()` - Override for custom streaming logic
 * - `executeTool()` - Override for custom tool execution logic
 *
 * @example
 * ```typescript
 * // Default behavior - works automatically (no execute() needed!)
 * @Agent({
 *   name: 'research-agent',
 *   description: 'Researches topics',
 *   systemInstructions: 'You are a research assistant. Search and summarize topics.',
 *   llm: { provider: 'openai', model: 'gpt-4-turbo', apiKey: { env: 'OPENAI_API_KEY' } },
 *   tools: [WebSearchTool],
 * })
 * export default class ResearchAgent extends AgentContext {}
 *
 * // Custom behavior - override execute() only when needed
 * @Agent({ ... })
 * export default class CustomAgent extends AgentContext {
 *   async execute(input: Input): Promise<Output> {
 *     // Custom pre-processing
 *     const result = await super.execute(input);  // Call default loop
 *     // Custom post-processing
 *     return result;
 *   }
 * }
 * ```
 */
export class AgentContext<
  InSchema extends ToolInputType = ToolInputType,
  OutSchema extends ToolOutputType = ToolOutputType,
  In = AgentInputOf<{ inputSchema: InSchema }>,
  Out = AgentOutputOf<{ outputSchema: OutSchema }>,
> extends ExecutionContextBase<Out> {
  protected readonly agentId: string;
  protected readonly agentName: string;
  readonly metadata: AgentMetadata;

  /** The LLM adapter for this agent */
  protected readonly llmAdapter: AgentLlmAdapter;

  /** Agent-scoped provider registry (if isolated scope is enabled) */
  protected readonly agentScope?: ProviderRegistryInterface;

  /** System instructions for the agent's LLM */
  protected readonly systemInstructions: string;

  /** Tool definitions available to this agent */
  protected readonly toolDefinitions: AgentToolDefinition[];

  /** Function to execute tools - provided by AgentInstance */
  protected readonly toolExecutor?: ToolExecutor;

  /** Function to call another agent - provided by AgentInstance */
  private readonly agentInvoker?: AgentInvoker;

  /** The agent's private scope, where `callTool()` finds its own tools and nested agents */
  private readonly privateScope?: AgentPrivateScope;

  // ---- Internal fields for fallback elicitation support
  /** @internal Agent name for fallback elicitation - set by CallAgentFlow */
  _agentNameInternal?: string;
  /** @internal Agent input for fallback elicitation - set by CallAgentFlow */
  _agentInputInternal?: unknown;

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

  /** @internal JSON-RPC id of the request that called the agent - set by CallAgentFlow, for its notifications */
  _jsonRpcRequestIdInternal?: string | number;

  constructor(args: AgentCtorArgs<In>) {
    const {
      metadata,
      input,
      providers,
      logger,
      llmAdapter,
      agentScope,
      toolDefinitions,
      toolExecutor,
      agentInvoker,
      privateScope,
      progressToken,
    } = args;
    super({
      providers,
      logger: logger.child(`agent:${metadata.id ?? metadata.name}`),
      authInfo: args.authInfo,
      // Aborts when the call stops, as a tool's: a persistent question the agent waits on then stops waiting
      signal: args.signal,
    });
    this.agentName = metadata.name;
    this.agentId = metadata.id ?? metadata.name;
    this.metadata = metadata;
    this._input = input;
    this.llmAdapter = llmAdapter;
    this.agentScope = agentScope;
    this.systemInstructions = metadata.systemInstructions ?? '';
    this.toolDefinitions = toolDefinitions ?? [];
    this.toolExecutor = toolExecutor;
    this.agentInvoker = agentInvoker;
    this.privateScope = privateScope;
    this._progressToken = progressToken;
  }

  /**
   * Execute the agent with the given input.
   *
   * **Default behavior:** Runs the agent execution loop automatically:
   * - Sends input + system instructions to the LLM
   * - Executes tool calls as needed
   * - Sends notifications on tool calls and output
   * - Returns the final response
   *
   * **Override this method** only when you need custom behavior:
   * - Custom pre/post processing
   * - Custom response formatting
   * - Multi-step workflows
   *
   * @example
   * ```typescript
   * // Custom behavior - call super.execute() for default loop
   * async execute(input: Input): Promise<Output> {
   *   this.notify('Starting custom agent...', 'info');
   *   const result = await super.execute(input);
   *   return { ...result, customField: 'added' };
   * }
   * ```
   */
  async execute(input: In): Promise<Out> {
    return this.runAgentLoop(input);
  }

  /**
   * Run the agent execution loop.
   *
   * This is the default implementation that:
   * 1. Builds prompt from input + system instructions
   * 2. Sends to LLM with available tools
   * 3. Executes tool calls and loops until final response
   * 4. Sends notifications on tool calls and output
   *
   * With `execution.enableStreaming`, when the request carries a progress token and the model can be
   * streamed (see {@link streamsReplies}), the model's text is sent as it arrives, one
   * `notifications/progress` per chunk (see {@link streamAgentLoop}). The result is the same either way.
   */
  protected async runAgentLoop(input: In): Promise<Out> {
    // Build user message from input
    const userMessage = this.buildUserMessage(input);

    // Stream the model's text to the client, when it asked for progress and the model can stream
    const streaming = this.streamsReplies();

    // Determine if auto progress is enabled
    const enableAutoProgress =
      this.metadata.execution?.enableAutoProgress === true && this.metadata.execution?.enableNotifications !== false;
    const maxIterations = this.metadata.execution?.maxIterations ?? 10;
    const notificationInterval = this.metadata.execution?.notificationInterval ?? 1000;

    // Each iteration owns an equal share of 0-80: its model call the first half, its tool calls the second
    const iterationShare = 80 / maxIterations;
    let iterationStart = 0;
    let lastSentProgress = -1;
    let lastAutoProgressAt: number | undefined;
    const autoProgress = (progress: number, message: string, isFinal = false) => {
      // A streamed run's progress notifications carry its text: automatic updates would be mixed into it
      if (streaming) return;
      // The call has already ended: its client takes no more updates
      if (this.signal?.aborted) return;
      const now = Date.now();
      // MCP requires every progress value to be higher than the one before it
      if (progress <= lastSentProgress) return;
      if (!isFinal && lastAutoProgressAt !== undefined && now - lastAutoProgressAt < notificationInterval) return;
      lastAutoProgressAt = now;
      lastSentProgress = progress;
      void this.progress(progress, 100, message);
    };

    // Create execution loop: every completion goes through completion(), or streamCompletion() in a
    // streamed run, so an override sees them all
    const loop = new AgentExecutionLoop({
      adapter: {
        completion: (prompt, tools, options) => this.completion(prompt, tools, options),
        ...(streaming && {
          streamCompletion: (prompt, tools, options) => this.streamCompletion(prompt, tools, options),
        }),
      },
      agentId: this.agentId,
      systemInstructions: this.systemInstructions,
      tools: this.toolDefinitions,
      maxIterations,
      timeout: this.metadata.execution?.timeout ?? 120000,
      // The call's own stop (cancelled, or failed by `timeout.executeMs`) stops the loop too
      signal: this.signal,
      logger: this.logger,
      completionOptions: this.completionOptions(),

      // Auto progress callbacks (only when enabled)
      onLlmStart: enableAutoProgress
        ? (iteration: number, maxIter: number) => {
            iterationStart = (iteration - 1) * iterationShare;
            autoProgress(Math.round(iterationStart), `Starting LLM call (iteration ${iteration}/${maxIter})`);
          }
        : undefined,

      onLlmComplete: enableAutoProgress
        ? (iteration: number, usage?: { promptTokens?: number; completionTokens?: number }) => {
            const usageStr = usage ? ` (${usage.promptTokens ?? 0}P + ${usage.completionTokens ?? 0}C tokens)` : '';
            autoProgress(Math.round(iterationStart + iterationShare / 2), `LLM response received${usageStr}`);
          }
        : undefined,

      onToolsIdentified: enableAutoProgress
        ? (count: number, names: string[]) => {
            this.notify(`Identified ${count} tool call(s): ${names.join(', ')}`, 'info');
          }
        : undefined,

      onToolStart: enableAutoProgress
        ? (toolCall: AgentToolCall, index: number, total: number) => {
            const toolsDone = (index + 1) / (total + 1);
            const toolProgress = iterationStart + (iterationShare / 2) * (1 + toolsDone);
            autoProgress(Math.round(toolProgress), `Executing tool ${index + 1}/${total}: ${toolCall.name}`);
          }
        : undefined,

      onComplete: enableAutoProgress
        ? (content: string | null, error?: Error) => {
            autoProgress(
              100,
              error ? `Agent failed: ${toMcpError(error).getPublicMessage()}` : 'Agent completed',
              true,
            );
          }
        : undefined,

      // Standard notification callbacks (always active when notifications enabled)
      onToolCall: (toolCall: AgentToolCall) => {
        if (this.metadata.execution?.enableNotifications !== false) {
          this.notify(`Calling tool: ${toolCall.name}`, 'info');
        }
        this.logger.debug(`Tool call: ${toolCall.name}`, { args: toolCall.arguments });
      },

      onToolResult: (toolCall: AgentToolCall, result: unknown, error?: Error) => {
        if (error) {
          // The client reads what it would for this error as a tool call's result in production
          const reported = toMcpError(error);
          if (this.metadata.execution?.enableNotifications !== false) {
            this.notify(`Tool ${toolCall.name} failed: ${reported.getPublicMessage()}`, 'error');
          }
          this.logger.error(`Tool ${toolCall.name} failed (${reported.errorId})`, error);
        } else {
          this.logger.debug(`Tool ${toolCall.name} completed`, { result });
        }
      },

      onContent: (content: string) => {
        // Stream content as notifications if enabled
        if (this.metadata.execution?.enableNotifications !== false) {
          this.logger.debug(`Content received: ${content.slice(0, 100)}...`);
        }
      },
    });

    // Every tool call of the model goes through executeTool(), so an override of it sees them all
    const executor: ToolExecutor = async (name, args) => this.executeTool(name, args);

    // Run the loop
    const result = streaming
      ? await this.streamAgentLoop(loop.runStreaming(userMessage, executor))
      : await loop.run(userMessage, executor);

    if (!result.success && result.error) {
      throw result.error;
    }

    // Parse the LLM response as output (an `outputSchema` validates it once, after the run)
    return this.parseAgentResponse(result.content) as Out;
  }

  /**
   * Whether this run streams the model's text: `execution.enableStreaming` is set, the request carries a
   * progress token (`_meta.progressToken`) for the notifications to go out on, and the model can be
   * streamed: the agent's LLM adapter has `streamCompletion()`, or this class overrides
   * `streamCompletion()`. A class that overrides `completion()` alone is not streamed, so its override
   * keeps seeing every completion. Otherwise the run is not streamed, as without the option.
   */
  protected streamsReplies(): boolean {
    if (this.metadata.execution?.enableStreaming !== true || this._progressToken === undefined) return false;
    const overridesCompletion = this.completion !== AgentContext.prototype.completion;
    const overridesStreamCompletion = this.streamCompletion !== AgentContext.prototype.streamCompletion;
    return (
      overridesStreamCompletion || (!overridesCompletion && typeof this.llmAdapter.streamCompletion === 'function')
    );
  }

  /**
   * Run a streamed loop to its end, sending each chunk of the model's text as it arrives in a
   * `notifications/progress` on the request's progress token: `progress` counts the chunks (1, 2, 3, ...,
   * across the whole run, so it only rises), `message` is the chunk, and `total` is left out. This
   * includes text the model writes before it calls tools. Returns the run's result.
   */
  protected async streamAgentLoop(
    events: AsyncGenerator<AgentStreamEvent, AgentExecutionResult>,
  ): Promise<AgentExecutionResult> {
    let chunks = 0;
    for (let step = await events.next(); ; step = await events.next()) {
      if (step.done) return step.value;
      const event = step.value;
      if (event.type === 'content' && event.content) {
        chunks += 1;
        await this.progress(chunks, undefined, event.content);
      }
    }
  }

  /**
   * The options the loop passes to every completion: the generation settings of the agent's `llm`
   * (`temperature`, `maxTokens`) when it sets them.
   */
  protected completionOptions(): AgentCompletionOptions {
    const llm = this.metadata.llm as { temperature?: number; maxTokens?: number } | undefined;
    return {
      ...(llm?.temperature !== undefined && { temperature: llm.temperature }),
      ...(llm?.maxTokens !== undefined && { maxTokens: llm.maxTokens }),
    };
  }

  /**
   * Build the user message from input.
   * Override this to customize how input is formatted for the LLM.
   */
  protected buildUserMessage(input: In): string {
    if (typeof input === 'string') {
      return input;
    }
    // For object inputs, include the query/message/prompt field if present
    const inputObj = input as Record<string, unknown>;
    if (inputObj['query']) return String(inputObj['query']);
    if (inputObj['message']) return String(inputObj['message']);
    if (inputObj['prompt']) return String(inputObj['prompt']);
    if (inputObj['input']) return String(inputObj['input']);
    // Fallback: stringify the entire input
    return JSON.stringify(input);
  }

  /**
   * Parse the LLM response into the expected output format.
   * Override this to customize response parsing.
   */
  protected parseAgentResponse(content: string | null): Out {
    if (content === null) {
      return { response: '' } as Out;
    }

    // Try to parse as JSON if it looks like JSON
    if (content.trim().startsWith('{') || content.trim().startsWith('[')) {
      try {
        return JSON.parse(content) as Out;
      } catch {
        // Not valid JSON, return as text response
      }
    }

    // Return as a simple response object
    return { response: content } as Out;
  }

  // ============================================================================
  // Input/Output Properties
  // ============================================================================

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

  // ============================================================================
  // LLM Methods (Overridable)
  // ============================================================================

  /**
   * Generate a completion from the LLM.
   *
   * Override this method to add custom pre/post processing:
   *
   * @example
   * ```typescript
   * protected override async completion(prompt, tools, options) {
   *   console.log('Pre-processing...');
   *   const result = await super.completion(prompt, tools, options);
   *   console.log('Post-processing...');
   *   return result;
   * }
   * ```
   */
  protected async completion(
    prompt: AgentPrompt,
    tools?: AgentToolDefinition[],
    options?: AgentCompletionOptions,
  ): Promise<AgentCompletion> {
    return this.modelAdapter().completion(prompt, tools, options);
  }

  /**
   * Stream a completion from the LLM: what a streamed run (`execution.enableStreaming`) calls the model
   * through, instead of {@link completion}.
   *
   * Override this method to add custom streaming logic.
   */
  protected async *streamCompletion(
    prompt: AgentPrompt,
    tools?: AgentToolDefinition[],
    options?: AgentCompletionOptions,
  ): AsyncGenerator<AgentCompletionChunk> {
    const adapter = this.modelAdapter();
    if (!adapter.streamCompletion) {
      // Fallback: wrap non-streaming completion as a single chunk
      const result = await this.completion(prompt, tools, options);
      yield { type: 'done', completion: result };
      return;
    }
    yield* adapter.streamCompletion(prompt, tools, options);
  }

  private modelAdapter(): AgentLlmAdapter {
    return this.llmAdapter.needsProviderToolNames ? withProviderToolNames(this.llmAdapter) : this.llmAdapter;
  }

  /**
   * Execute a tool by name with the given arguments.
   *
   * Override this method to add custom tool execution logic:
   * - Logging
   * - Caching
   * - Error handling
   * - Tool call interception
   */
  protected async executeTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (!this.toolExecutor) {
      throw new AgentMethodNotAvailableError('executeTool', this.agentName);
    }
    return this.toolExecutor(name, args);
  }

  /**
   * Invoke another agent by id (or name) and return its output.
   *
   * The agent called must be one this agent's model could call too: one of its nested agents
   * (`agents: [...]`), or, with `swarm.canSeeOtherAgents`, another agent of its scope that it sees
   * (`swarm.visibleAgents`, when set, lists them; an agent with `swarm.isVisible: false` is never
   * seen). The call runs through the called agent's `invoke_<agent>` tool, so everything that agent
   * declares (authorities, rate limit, concurrency, timeout, hooks) applies, and counts toward
   * `swarm.maxCallDepth`.
   *
   * @throws AgentVisibilityError when the agent exists but this agent doesn't see it
   * @throws AgentNotFoundError when no such agent exists
   * @throws AgentToolExecutionError when the called agent fails
   */
  protected async invokeAgent(agentId: string, input: unknown): Promise<unknown> {
    if (!this.agentInvoker) {
      throw new AgentMethodNotAvailableError('invokeAgent', this.agentName);
    }
    return this.agentInvoker(agentId, input);
  }

  /** An agent calls tools on the `'agent'` surface, as its model's tool calls do. */
  protected override callToolSurface(): CallSurface {
    return 'agent';
  }

  /** The agent's own tools and its nested agents' `invoke_<agent>` tools run in its private scope. */
  protected override callToolScope(name: string): Pick<ScopeEntry, 'runFlow'> & Partial<ToolLookupScope> {
    const privateScope = this.privateScope;
    const isPrivateTool = privateScope && lookupTool(privateScope, name);
    return isPrivateTool ? privateScope : super.callToolScope(name);
  }

  // ============================================================================
  // Notification Methods
  // ============================================================================

  /**
   * Send a notification message to the current session.
   * Uses 'notifications/message' per MCP 2025-11-25 spec, on the call's own response stream,
   * so the client has it before the call's result.
   *
   * Use this to report progress during long-running operations.
   *
   * @param message - The notification message (string) or structured data (object)
   * @param level - One of the eight MCP log levels, 'debug' through 'emergency' (default: 'info')
   * @returns true if the notification was sent, false if session unavailable
   *
   * @example
   * ```typescript
   * async execute(input: Input): Promise<Output> {
   *   await this.notify('Starting agent processing...', 'info');
   *   await this.notify({ step: 1, total: 5, status: 'in_progress' });
   *   // ... processing
   *   return result;
   * }
   * ```
   */
  protected async notify(message: string | Record<string, unknown>, level: McpLoggingLevel = 'info'): Promise<boolean> {
    // Log locally
    const logMessage = typeof message === 'string' ? message : JSON.stringify(message);
    if (level === 'error') {
      this.logger.error(logMessage);
    } else if (level === 'warning') {
      this.logger.warn(logMessage);
    } else {
      this.logger.info(logMessage);
    }

    const data = typeof message === 'string' ? { message } : message;

    // Protocol 2026-07-28: log messages ride the request's own response stream, as a tool's do
    const sink = this.requestNotificationSink();
    if (sink) return sink.log(level, this.agentName, data);

    const sessionId = this.authInfo.sessionId;
    if (!sessionId) {
      return false;
    }

    return this.scope.notifications.sendLogMessageToSession(
      sessionId,
      level,
      this.agentName,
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
   * @param progress - Current progress value (should increase monotonically)
   * @param total - Total progress value (optional)
   * @param message - Progress message (optional)
   * @returns true if the notification was sent, false if no progressToken or session
   *
   * @example
   * ```typescript
   * async execute(input: Input): Promise<Output> {
   *   for (let i = 0; i < 10; i++) {
   *     await this.progress(i + 1, 10, `Step ${i + 1} of 10`);
   *     await doWork();
   *   }
   *   return result;
   * }
   * ```
   */
  protected async progress(progress: number, total?: number, message?: string): Promise<boolean> {
    // Protocol 2026-07-28: progress rides the request's own response stream, as a tool's does
    const sink = this.requestNotificationSink();
    if (sink) return sink.progress(progress, total, message);

    if (this._progressToken === undefined) {
      this.logger.debug('Cannot send progress: no progressToken in request');
      return false;
    }

    const sessionId = this.authInfo.sessionId;
    if (!sessionId) {
      this.logger.warn('Cannot send progress: no session ID');
      return false;
    }

    return this.scope.notifications.sendProgressNotification(
      sessionId,
      this._progressToken,
      progress,
      total,
      message,
      this._jsonRpcRequestIdInternal,
      requestConnectionOf(this.authInfo),
    );
  }

  /**
   * Request interactive input from the user during agent execution.
   *
   * Sends an elicitation request to the client for user input. The client
   * presents the message and a form (or URL) to collect user response.
   *
   * Only one elicit per session is allowed. A new elicit will cancel any pending one.
   * On timeout, an ElicitationTimeoutError is thrown to kill agent execution.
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
  protected async elicit<S extends ZodType>(
    message: string,
    requestedSchema: S,
    options?: ElicitOptions,
  ): Promise<ElicitResult<S extends ZodType<infer O> ? O : unknown>> {
    return performElicit(
      {
        sessionId: this.authInfo.sessionId,
        getClientCapabilities: (sid) => this.scope.notifications.getClientCapabilities(sid, this.authInfo),
        // The request holds what answers this question: a fallback answer the owner already sent
        // (the re-run of its call), or the 2026-07-28 exchange.
        tryGetContext: () => this.tryGetContext() ?? this.runningRequestContext(),
        entryName: this._agentNameInternal ?? this.agentName,
        entryInput: this._agentInputInternal ?? this.input,
        elicitationEnabled: this.scope.metadata.elicitation?.enabled === true,
        questions: this.scope.persistentQuestions,
        signal: this.signal,
      },
      message,
      requestedSchema,
      options,
    );
  }

  /** The stream a 2026-07-28 request's notifications ride, when the agent runs in one. */
  private requestNotificationSink() {
    return (this.tryGetContext() ?? this.runningRequestContext())?.getRequestNotificationSink?.();
  }

  /**
   * The context of the request this agent runs in. An agent is built with its own provider registry,
   * which holds no request-scoped instances, so the context is read from the running request.
   */
  private runningRequestContext(): FrontMcpContext | undefined {
    try {
      return this.scope.providers.get(FrontMcpContextStorage).getStore();
    } catch {
      return undefined;
    }
  }

  /**
   * Respond with the final output and end execution.
   *
   * This sets the output and throws to exit the flow immediately.
   */
  respond(value: Out): never {
    this.output = value;
    FlowControl.respond<Out>(value);
  }

  // ============================================================================
  // Platform Detection API
  // ============================================================================

  /**
   * Get the detected AI platform type for the current session.
   */
  get platform(): AIPlatformType {
    const payloadPlatform = this.authInfo.sessionIdPayload?.platformType;
    if (payloadPlatform && payloadPlatform !== 'unknown') {
      return payloadPlatform;
    }
    const requestPlatform = this.tryGetContext()?.platformType;
    if (requestPlatform && requestPlatform !== 'unknown') {
      return requestPlatform;
    }
    const sessionId = this.authInfo.sessionId;
    if (!sessionId) {
      return 'unknown';
    }
    return this.scope.notifications.getPlatformType(sessionId, this.authInfo);
  }

  /**
   * Get the client info (name and version) for the current session.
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
