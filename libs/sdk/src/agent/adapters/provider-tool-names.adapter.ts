import { mapProviderToolNames, type ProviderToolNames } from '@frontmcp/utils';

import type {
  AgentCompletion,
  AgentCompletionChunk,
  AgentCompletionOptions,
  AgentLlmAdapter,
  AgentPrompt,
  AgentToolCall,
  AgentToolDefinition,
} from '../../common';

/**
 * Wraps an adapter so the model sees tool names its provider accepts. OpenAI and Anthropic allow only
 * `^[a-zA-Z0-9_-]{1,64}$` in a function name, while an MCP tool name may hold `.` (`status-tools.get_status`) and run
 * to 128 characters. Each call maps the names of its tools, of the tool calls in its messages and of `toolChoice` to
 * provider names, and the tool calls the model answers with back to the MCP names. A name the provider accepts is
 * sent as it is, so an adapter whose tools all have such names sees no change.
 */
export function withProviderToolNames(adapter: AgentLlmAdapter): AgentLlmAdapter {
  if (adapter instanceof ProviderToolNamesAdapter) return adapter;
  return new ProviderToolNamesAdapter(adapter);
}

class ProviderToolNamesAdapter implements AgentLlmAdapter {
  streamCompletion?: AgentLlmAdapter['streamCompletion'];

  constructor(private readonly inner: AgentLlmAdapter) {
    // Streams only when the wrapped adapter does, so `supportsStreaming()` answers for it
    if (typeof inner.streamCompletion === 'function') {
      this.streamCompletion = (prompt, tools, options) => this.stream(prompt, tools, options);
    }
  }

  async completion(
    prompt: AgentPrompt,
    tools?: AgentToolDefinition[],
    options?: AgentCompletionOptions,
  ): Promise<AgentCompletion> {
    const names = namesOf(prompt, tools, options);
    const completion = await this.inner.completion(...toProvider(names, prompt, tools, options));
    return completionToMcp(names, completion);
  }

  private async *stream(
    prompt: AgentPrompt,
    tools?: AgentToolDefinition[],
    options?: AgentCompletionOptions,
  ): AsyncGenerator<AgentCompletionChunk> {
    const names = namesOf(prompt, tools, options);
    const stream = this.inner.streamCompletion?.(...toProvider(names, prompt, tools, options));
    if (!stream) return;
    for await (const chunk of stream) {
      yield {
        ...chunk,
        ...(chunk.toolCall?.name !== undefined && {
          toolCall: { ...chunk.toolCall, name: names.toMcp(chunk.toolCall.name) },
        }),
        ...(chunk.completion && { completion: completionToMcp(names, chunk.completion) }),
      };
    }
  }
}

/** One map for every tool name a call carries: its tools, the tool calls in its messages, and `toolChoice`. */
function namesOf(
  prompt: AgentPrompt,
  tools?: AgentToolDefinition[],
  options?: AgentCompletionOptions,
): ProviderToolNames {
  const names = (tools ?? []).map((tool) => tool.name);
  for (const message of prompt.messages) {
    for (const call of message.toolCalls ?? []) names.push(call.name);
    if (message.role === 'tool' && message.name) names.push(message.name);
  }
  const choice = options?.toolChoice;
  if (typeof choice === 'object' && choice !== null) names.push(choice.name);
  return mapProviderToolNames(names);
}

function toProvider(
  names: ProviderToolNames,
  prompt: AgentPrompt,
  tools?: AgentToolDefinition[],
  options?: AgentCompletionOptions,
): [AgentPrompt, AgentToolDefinition[] | undefined, AgentCompletionOptions | undefined] {
  const messages = prompt.messages.map((message) => ({
    ...message,
    ...(message.toolCalls && { toolCalls: renameCalls(message.toolCalls, names.toProvider) }),
    ...(message.role === 'tool' && message.name && { name: names.toProvider(message.name) }),
  }));
  const choice = options?.toolChoice;
  return [
    { ...prompt, messages },
    tools?.map((tool) => ({ ...tool, name: names.toProvider(tool.name) })),
    typeof choice === 'object' && choice !== null
      ? { ...options, toolChoice: { ...choice, name: names.toProvider(choice.name) } }
      : options,
  ];
}

function completionToMcp(names: ProviderToolNames, completion: AgentCompletion): AgentCompletion {
  return completion.toolCalls
    ? { ...completion, toolCalls: renameCalls(completion.toolCalls, names.toMcp) }
    : completion;
}

function renameCalls(calls: AgentToolCall[], rename: (name: string) => string): AgentToolCall[] {
  return calls.map((call) => ({ ...call, name: rename(call.name) }));
}
