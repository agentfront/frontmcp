/**
 * Anthropic LLM Adapter
 *
 * Wraps the official `@anthropic-ai/sdk` npm package for direct integration.
 * The `@anthropic-ai/sdk` package must be installed as a peer dependency.
 *
 * @example Using with API key
 * ```typescript
 * const adapter = new AnthropicAdapter({ model: 'claude-sonnet-4-6', apiKey: 'sk-ant-...' });
 * ```
 *
 * @example Using with pre-configured client
 * ```typescript
 * import Anthropic from '@anthropic-ai/sdk';
 * const adapter = new AnthropicAdapter({
 *   model: 'claude-sonnet-4-6',
 *   client: new Anthropic({ apiKey: 'sk-ant-...' }),
 * });
 * ```
 */

import {
  type AgentCompletion,
  type AgentCompletionChunk,
  type AgentCompletionOptions,
  type AgentLlmAdapter,
  type AgentMessage,
  type AgentPrompt,
  type AgentThinkingBlock,
  type AgentToolCall,
  type AgentToolDefinition,
} from '../../common';
import { BaseLlmAdapter, LlmAdapterError, type BaseLlmAdapterConfig, type LlmRequestOptions } from './base.adapter';

// ============================================================================
// Types for the Anthropic SDK (duck-typed to avoid import dependency)
// ============================================================================

interface AnthropicClient {
  messages: {
    create(
      params: AnthropicCreateParams & { stream?: false },
      requestOptions?: LlmRequestOptions,
    ): Promise<AnthropicMessage>;
    create(
      params: AnthropicCreateParams & { stream: true },
      requestOptions?: LlmRequestOptions,
    ): Promise<AnthropicStream>;
    create(
      params: AnthropicCreateParams,
      requestOptions?: LlmRequestOptions,
    ): Promise<AnthropicMessage | AnthropicStream>;
  };
}

interface AnthropicCreateParams {
  model: string;
  messages: AnthropicMessageParam[];
  system?: string;
  tools?: AnthropicTool[];
  tool_choice?: { type: 'auto' | 'any' | 'tool'; name?: string };
  temperature?: number;
  max_tokens: number;
  stop_sequences?: string[];
  stream?: boolean;
}

type AnthropicMessageParam =
  | { role: 'user'; content: string | AnthropicContentBlock[] }
  | { role: 'assistant'; content: string | AnthropicContentBlock[] };

type AnthropicContentBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string };

interface AnthropicTool {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
}

interface AnthropicMessage {
  content: AnthropicContentBlock[];
  stop_reason: string | null;
  usage: {
    input_tokens: number;
    output_tokens: number;
  };
}

interface AnthropicStream {
  [Symbol.asyncIterator](): AsyncIterator<AnthropicStreamEvent>;
}

type AnthropicStreamEvent =
  | { type: 'message_start'; message: { usage: { input_tokens: number; output_tokens: number } } }
  | { type: 'content_block_start'; index: number; content_block: AnthropicContentBlock }
  | { type: 'content_block_delta'; index: number; delta: AnthropicDelta }
  | { type: 'content_block_stop'; index: number }
  | { type: 'message_delta'; delta: { stop_reason: string }; usage?: { output_tokens: number } }
  | { type: 'message_stop' };

type AnthropicDelta =
  | { type: 'text_delta'; text: string }
  | { type: 'input_json_delta'; partial_json: string }
  | { type: 'thinking_delta'; thinking: string }
  | { type: 'signature_delta'; signature: string };

// ============================================================================
// Configuration
// ============================================================================

/**
 * Options of the Anthropic adapter alone.
 */
export interface AnthropicAdapterOptions {
  /**
   * Support models that think. Keep the `thinking` and `redacted_thinking` blocks of each reply
   * (on `AgentCompletion.thinking`) and send them back, unchanged and ahead of the tool calls, with
   * the tool results, as the API requires. And when a request is refused because of `temperature`,
   * which models that think don't accept, send it again without it, and leave it out from then on.
   *
   * Off by default in 1.x: the blocks are dropped and a refused `temperature` fails the request, and
   * the first time either happens a warning names this option. On by default in 2.0.
   * @default false
   */
  keepThinking?: boolean;
}

/**
 * Configuration for the Anthropic adapter.
 * Provide either `apiKey` (adapter creates client) or `client` (pre-configured).
 */
export type AnthropicAdapterConfig =
  | (BaseLlmAdapterConfig & AnthropicAdapterOptions & { client?: never })
  | (AnthropicAdapterOptions & {
      model: string;
      client: AnthropicClient;
      temperature?: number;
      maxTokens?: number;
      timeout?: number;
      maxRetries?: number;
    });

// ============================================================================
// Anthropic Adapter
// ============================================================================

const DEFAULT_MAX_TOKENS = 4096;

/** The 1.x behaviors `keepThinking` changes that this process has already warned about. */
const warnedWithoutKeepThinking = new Set<'thinking' | 'temperature'>();

/** Warn once per process that a 1.x behavior `keepThinking` changes took effect. */
function warnWithoutKeepThinking(kind: 'thinking' | 'temperature'): void {
  if (warnedWithoutKeepThinking.has(kind)) return;
  warnedWithoutKeepThinking.add(kind);
  console.warn(
    kind === 'thinking'
      ? "[frontmcp] AnthropicAdapter: the model's reply had thinking blocks, which are dropped and not sent back " +
          'with the tool results. Set keepThinking: true to keep them; it becomes the default in 2.0.'
      : '[frontmcp] AnthropicAdapter: the model refused the request because of temperature. Remove temperature, or ' +
          'set keepThinking: true to send the request again without it; keepThinking becomes the default in 2.0.',
  );
}

/** Whether the API refused a request because of its `temperature` (a 400 that names it). */
function refusesTemperature(error: unknown): boolean {
  const status = (error as { status?: number } | undefined)?.status;
  const message = error instanceof Error ? error.message : String(error);
  return status === 400 && /temperature/i.test(message);
}

/** The params without `temperature`, for a model that refused it. */
function withoutTemperature(params: AnthropicCreateParams): AnthropicCreateParams {
  if (params.temperature === undefined) return params;
  const rest = { ...params };
  delete rest.temperature;
  return rest;
}

export class AnthropicAdapter extends BaseLlmAdapter implements AgentLlmAdapter {
  private client: AnthropicClient | undefined;
  private readonly providedClient: AnthropicClient | undefined;
  private readonly keepThinking: boolean;
  /** Set once the API refused `temperature` with `keepThinking` on: it is left out from then on. */
  private temperatureRefused: boolean;

  constructor(config: AnthropicAdapterConfig) {
    if ('client' in config && config.client) {
      super({
        model: config.model,
        apiKey: '__client_provided__',
        temperature: config.temperature,
        maxTokens: config.maxTokens,
        timeout: config.timeout,
        maxRetries: config.maxRetries,
      });
      this.providedClient = config.client;
    } else {
      super(config as BaseLlmAdapterConfig);
    }
    this.keepThinking = config.keepThinking === true;
    this.temperatureRefused = false;
  }

  get needsProviderToolNames(): boolean {
    return true;
  }

  private async getClient(): Promise<AnthropicClient> {
    if (this.providedClient) {
      return this.providedClient;
    }
    if (this.client) {
      return this.client;
    }

    let Anthropic: new (config: Record<string, unknown>) => AnthropicClient;
    try {
      const mod = await import('@anthropic-ai/sdk');
      Anthropic = ((mod as Record<string, unknown>)['default'] as typeof Anthropic) ?? mod;
    } catch {
      throw new LlmAdapterError(
        'The "@anthropic-ai/sdk" package is not installed.\n\n' +
          'To use the Anthropic adapter, install it:\n\n' +
          '  npm install @anthropic-ai/sdk\n' +
          '  # or\n' +
          '  yarn add @anthropic-ai/sdk\n',
        'anthropic',
        'missing_dependency',
      );
    }

    const clientConfig: Record<string, unknown> = {
      apiKey: this.config.apiKey,
      timeout: this.config.timeout,
      maxRetries: this.config.maxRetries,
    };
    if (this.config.baseUrl) {
      clientConfig['baseURL'] = this.config.baseUrl;
    }

    this.client = new Anthropic(clientConfig);
    return this.client;
  }

  async completion(
    prompt: AgentPrompt,
    tools?: AgentToolDefinition[],
    options?: AgentCompletionOptions,
  ): Promise<AgentCompletion> {
    const merged = this.mergeOptions(options);
    const params = this.buildParams(prompt, tools, merged, false);

    return this.withRetry(
      async () => {
        try {
          const client = await this.getClient();
          const response = (await this.create(client, params, merged)) as AnthropicMessage;
          return this.parseResponse(response);
        } catch (error) {
          throw this.wrapError(error);
        }
      },
      this.config.maxRetries,
      merged.signal,
    );
  }

  override async *streamCompletion(
    prompt: AgentPrompt,
    tools?: AgentToolDefinition[],
    options?: AgentCompletionOptions,
  ): AsyncGenerator<AgentCompletionChunk> {
    const merged = this.mergeOptions(options);
    const params = this.buildParams(prompt, tools, merged, true);

    let content = '';
    const toolCalls: AgentToolCall[] = [];
    let currentToolIndex = -1;
    let currentToolArgs = '';
    let finishReason: AgentCompletion['finishReason'] = 'stop';
    let usage: AgentCompletion['usage'];
    // The reply's thinking blocks, by their index in the reply
    const thinking = new Map<number, AgentThinkingBlock>();

    try {
      const client = await this.getClient();
      const stream = (await this.create(client, params, merged)) as AnthropicStream;

      for await (const event of stream) {
        switch (event.type) {
          case 'message_start':
            if (event.message.usage) {
              usage = {
                promptTokens: event.message.usage.input_tokens,
                completionTokens: event.message.usage.output_tokens,
                totalTokens: event.message.usage.input_tokens + event.message.usage.output_tokens,
              };
            }
            break;

          case 'content_block_start':
            if (event.content_block.type === 'thinking' || event.content_block.type === 'redacted_thinking') {
              const block = event.content_block;
              thinking.set(
                event.index,
                block.type === 'thinking'
                  ? { type: 'thinking', thinking: block.thinking ?? '', signature: block.signature ?? '' }
                  : { type: 'redacted_thinking', data: block.data },
              );
            } else if (event.content_block.type === 'tool_use') {
              currentToolIndex = toolCalls.length;
              currentToolArgs = '';
              toolCalls.push({
                id: event.content_block.id,
                name: event.content_block.name,
                arguments: {},
              });
              yield {
                type: 'tool_call',
                toolCall: { id: event.content_block.id, name: event.content_block.name, arguments: {} },
              };
            }
            break;

          case 'content_block_delta':
            if (event.delta.type === 'text_delta') {
              content += event.delta.text;
              yield { type: 'content', content: event.delta.text };
            } else if (event.delta.type === 'input_json_delta') {
              currentToolArgs += event.delta.partial_json;
            } else {
              const block = thinking.get(event.index);
              if (block?.type === 'thinking' && event.delta.type === 'thinking_delta') {
                block.thinking += event.delta.thinking;
              } else if (block?.type === 'thinking' && event.delta.type === 'signature_delta') {
                block.signature += event.delta.signature;
              }
            }
            break;

          case 'content_block_stop':
            if (currentToolIndex >= 0) {
              if (currentToolArgs) {
                try {
                  toolCalls[currentToolIndex].arguments = JSON.parse(currentToolArgs);
                } catch {
                  toolCalls[currentToolIndex].arguments = {};
                }
              } else {
                toolCalls[currentToolIndex].arguments = {};
              }
              currentToolIndex = -1;
              currentToolArgs = '';
            }
            break;

          case 'message_delta':
            if (event.delta.stop_reason) {
              finishReason = this.mapStopReason(event.delta.stop_reason);
            }
            if (event.usage) {
              if (usage) {
                usage.completionTokens = event.usage.output_tokens;
                usage.totalTokens = usage.promptTokens + event.usage.output_tokens;
              }
            }
            break;
        }
      }

      const completion: AgentCompletion = {
        content: content || null,
        finishReason,
      };
      if (toolCalls.length > 0) completion.toolCalls = toolCalls;
      if (usage) completion.usage = usage;
      this.attachThinking(
        completion,
        [...thinking.entries()].sort(([a], [b]) => a - b).map(([, block]) => block),
      );

      yield { type: 'done', completion };
    } catch (error) {
      throw this.wrapError(error);
    }
  }

  // ============================================================================
  // Internal Methods
  // ============================================================================

  private buildParams(
    prompt: AgentPrompt,
    tools: AgentToolDefinition[] | undefined,
    options: AgentCompletionOptions,
    stream: boolean,
  ): AnthropicCreateParams {
    const params: AnthropicCreateParams = {
      model: this.config.model,
      messages: this.formatAnthropicMessages(prompt.messages) as AnthropicMessageParam[],
      max_tokens: options.maxTokens ?? this.config.maxTokens ?? DEFAULT_MAX_TOKENS,
      stream,
    };

    if (prompt.system) {
      params.system = prompt.system;
    }
    if (options.temperature !== undefined && !this.temperatureRefused) params.temperature = options.temperature;
    if (options.stopSequences?.length) params.stop_sequences = options.stopSequences;

    if (tools?.length) {
      params.tools = this.formatTools(tools) as AnthropicTool[];
    }

    if (options.toolChoice) {
      if (options.toolChoice === 'none') {
        // Anthropic doesn't have a 'none' tool_choice; omit tools instead
        delete params.tools;
      } else if (options.toolChoice === 'auto') {
        if (!params.tools?.length) {
          throw new LlmAdapterError(
            'toolChoice "auto" requires at least one tool to be provided',
            'anthropic',
            'invalid_request',
          );
        }
        params.tool_choice = { type: 'auto' };
      } else if (options.toolChoice === 'required') {
        if (!params.tools?.length) {
          throw new LlmAdapterError(
            'toolChoice "required" requires at least one tool to be provided',
            'anthropic',
            'invalid_request',
          );
        }
        params.tool_choice = { type: 'any' };
      } else if (typeof options.toolChoice === 'object' && 'name' in options.toolChoice) {
        if (!params.tools?.length) {
          throw new LlmAdapterError(
            `toolChoice references tool "${options.toolChoice.name}" but no tools were provided`,
            'anthropic',
            'invalid_request',
          );
        }
        params.tool_choice = { type: 'tool', name: options.toolChoice.name };
      }
    }

    return params;
  }

  private formatAnthropicMessages(messages: AgentMessage[]): unknown[] {
    const result: unknown[] = [];

    for (const msg of messages) {
      switch (msg.role) {
        case 'system':
          throw new LlmAdapterError(
            'Anthropic does not support system messages mid-conversation. ' +
              'Use the top-level systemInstructions instead.',
            'anthropic',
            'invalid_message',
          );

        case 'user':
          result.push({ role: 'user', content: msg.content ?? '' });
          break;

        case 'assistant': {
          // The API takes a reply's thinking back unchanged, ahead of its text and tool calls
          const blocks: AnthropicContentBlock[] = this.keepThinking && msg.thinking?.length ? [...msg.thinking] : [];
          if (msg.content) {
            blocks.push({ type: 'text', text: msg.content });
          }
          if (msg.toolCalls?.length) {
            for (const tc of msg.toolCalls) {
              blocks.push({
                type: 'tool_use',
                id: tc.id,
                name: tc.name,
                input: tc.arguments,
              });
            }
          }
          result.push({
            role: 'assistant',
            content:
              blocks.length === 1 && blocks[0].type === 'text'
                ? (blocks[0] as { type: 'text'; text: string }).text
                : blocks,
          });
          break;
        }

        case 'tool':
          if (!msg.toolCallId) {
            throw new LlmAdapterError('Tool message is missing required toolCallId', 'anthropic', 'invalid_request');
          }
          // Tool results in Anthropic go as user messages with tool_result content
          result.push({
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: msg.toolCallId,
                content: msg.content ?? '',
              },
            ],
          });
          break;
      }
    }

    return result;
  }

  protected formatMessage(message: AgentMessage): unknown {
    // Delegated to formatAnthropicMessages for proper content block handling
    return { role: message.role, content: message.content ?? '' };
  }

  protected formatTools(tools: AgentToolDefinition[]): unknown[] {
    return tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.parameters,
    }));
  }

  protected parseResponse(response: unknown): AgentCompletion {
    const res = response as AnthropicMessage;

    let textContent = '';
    const toolCalls: AgentToolCall[] = [];
    const thinking: AgentThinkingBlock[] = [];

    for (const block of res.content) {
      if (block.type === 'thinking' || block.type === 'redacted_thinking') {
        thinking.push(block);
      } else if (block.type === 'text') {
        textContent += block.text;
      } else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id,
          name: block.name,
          arguments: block.input,
        });
      }
    }

    const completion: AgentCompletion = {
      content: textContent || null,
      finishReason: this.mapStopReason(res.stop_reason),
    };

    if (res.usage) {
      completion.usage = {
        promptTokens: res.usage.input_tokens,
        completionTokens: res.usage.output_tokens,
        totalTokens: res.usage.input_tokens + res.usage.output_tokens,
      };
    }

    if (toolCalls.length > 0) {
      completion.toolCalls = toolCalls;
      completion.finishReason = 'tool_calls';
    }
    this.attachThinking(completion, thinking);

    return completion;
  }

  /** Keep a reply's thinking blocks on the completion with `keepThinking`; without it they are dropped. */
  private attachThinking(completion: AgentCompletion, thinking: AgentThinkingBlock[]): void {
    if (thinking.length === 0) return;
    if (this.keepThinking) completion.thinking = thinking;
    else warnWithoutKeepThinking('thinking');
  }

  /**
   * Send a request. With `keepThinking`, a request refused because of its `temperature` is sent again
   * without it, and later requests leave it out.
   */
  private async create(
    client: AnthropicClient,
    params: AnthropicCreateParams,
    options: AgentCompletionOptions,
  ): Promise<AnthropicMessage | AnthropicStream> {
    // An outer retry sends the params it built before the refusal: leave temperature out of those too
    const request = this.temperatureRefused ? withoutTemperature(params) : params;
    try {
      return await client.messages.create(request, this.requestOptions(options));
    } catch (error) {
      if (request.temperature === undefined || !refusesTemperature(error)) throw error;
      if (!this.keepThinking) {
        warnWithoutKeepThinking('temperature');
        throw error;
      }
      this.temperatureRefused = true;
      return client.messages.create(withoutTemperature(request), this.requestOptions(options));
    }
  }

  private mapStopReason(reason: string | null): AgentCompletion['finishReason'] {
    if (!reason) return 'stop';
    switch (reason) {
      case 'end_turn':
      case 'stop_sequence':
        return 'stop';
      case 'max_tokens':
        return 'length';
      case 'tool_use':
        return 'tool_calls';
      default:
        return 'stop';
    }
  }

  private wrapError(error: unknown): LlmAdapterError {
    if (error instanceof LlmAdapterError) return error;

    const err = error instanceof Error ? error : new Error(String(error));
    const message = err.message;
    const statusCode = (error as { status?: number })?.status;

    if (statusCode === 429 || message.includes('rate limit')) {
      return new LlmAdapterError(message, 'anthropic', 'rate_limit', 429, error);
    }
    if (statusCode === 401 || message.includes('invalid x-api-key') || message.includes('authentication')) {
      return new LlmAdapterError(message, 'anthropic', 'authentication', 401, error);
    }
    if (message.includes('context length') || message.includes('too many tokens')) {
      return new LlmAdapterError(message, 'anthropic', 'context_length_exceeded', 400, error);
    }
    if (statusCode === 404 || message.includes('model_not_found')) {
      return new LlmAdapterError(message, 'anthropic', 'model_not_found', 404, error);
    }

    return new LlmAdapterError(message, 'anthropic', undefined, statusCode, error);
  }
}
