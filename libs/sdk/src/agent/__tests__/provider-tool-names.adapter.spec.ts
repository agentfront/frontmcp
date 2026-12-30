import type {
  AgentCompletion,
  AgentCompletionChunk,
  AgentCompletionOptions,
  AgentLlmAdapter,
  AgentPrompt,
  AgentToolDefinition,
} from '../../common';
import { supportsStreaming } from '../../common/interfaces/llm-adapter.interface';
import { withProviderToolNames } from '../adapters/provider-tool-names.adapter';

const LONG_NAME = `${'reporting'.repeat(8)}.monthly_summary`;
const tools: AgentToolDefinition[] = [
  { name: 'status-tools.get_status', parameters: {} },
  { name: 'status-tools_get_status', parameters: {} },
  { name: LONG_NAME, parameters: {} },
];

/** An adapter that records what it was sent and answers with a call to every tool it was offered. */
function recordingAdapter(streams: boolean) {
  const sent: Array<{ prompt: AgentPrompt; tools?: AgentToolDefinition[]; options?: AgentCompletionOptions }> = [];
  const answer = (offered?: AgentToolDefinition[]): AgentCompletion => ({
    content: null,
    finishReason: 'tool_calls',
    toolCalls: (offered ?? []).map((tool, index) => ({ id: `call-${index}`, name: tool.name, arguments: {} })),
  });
  const adapter: AgentLlmAdapter = {
    async completion(prompt, offered, options) {
      sent.push({ prompt, tools: offered, options });
      return answer(offered);
    },
    ...(streams && {
      async *streamCompletion(prompt, offered, options): AsyncGenerator<AgentCompletionChunk> {
        sent.push({ prompt, tools: offered, options });
        const completion = answer(offered);
        for (const toolCall of completion.toolCalls ?? []) yield { type: 'tool_call', toolCall };
        yield { type: 'done', completion };
      },
    }),
  };
  return { adapter, sent };
}

const valid = /^[a-zA-Z0-9_-]{1,64}$/;

describe('withProviderToolNames', () => {
  it('sends names the provider accepts and maps the tool calls back', async () => {
    const { adapter, sent } = recordingAdapter(false);
    const prompt: AgentPrompt = {
      messages: [
        { role: 'user', content: 'status?' },
        {
          role: 'assistant',
          content: null,
          toolCalls: [{ id: 'old', name: 'status-tools.get_status', arguments: {} }],
        },
        { role: 'tool', content: 'ok', toolCallId: 'old', name: 'status-tools.get_status' },
      ],
    };

    const completion = await withProviderToolNames(adapter).completion(prompt, tools, {
      toolChoice: { name: 'status-tools.get_status' },
    });

    const offered = sent[0].tools?.map((tool) => tool.name) ?? [];
    expect(offered.every((name) => valid.test(name))).toBe(true);
    expect(new Set(offered).size).toBe(3);
    expect(offered[1]).toBe('status-tools_get_status');
    const dotted = offered[0];
    expect(sent[0].prompt.messages[1].toolCalls?.[0].name).toBe(dotted);
    expect(sent[0].prompt.messages[2].name).toBe(dotted);
    expect(sent[0].options?.toolChoice).toEqual({ name: dotted });
    expect(completion.toolCalls?.map((call) => call.name)).toEqual(tools.map((tool) => tool.name));
  });

  it('maps the tool calls of a stream back, chunks and the final completion alike', async () => {
    const { adapter } = recordingAdapter(true);
    const wrapped = withProviderToolNames(adapter);
    expect(supportsStreaming(wrapped)).toBe(true);

    const chunks: AgentCompletionChunk[] = [];
    for await (const chunk of wrapped.streamCompletion!({ messages: [] }, tools)) chunks.push(chunk);

    const streamed = chunks.filter((chunk) => chunk.type === 'tool_call').map((chunk) => chunk.toolCall?.name);
    expect(streamed).toEqual(tools.map((tool) => tool.name));
    expect(chunks.at(-1)?.completion?.toolCalls?.map((call) => call.name)).toEqual(tools.map((tool) => tool.name));
  });

  it('streams only when the wrapped adapter does, and sends valid names unchanged', async () => {
    const { adapter, sent } = recordingAdapter(false);
    const wrapped = withProviderToolNames(adapter);

    expect(supportsStreaming(wrapped)).toBe(false);
    await wrapped.completion({ messages: [] }, [{ name: 'get_status', parameters: {} }]);
    expect(sent[0].tools).toEqual([{ name: 'get_status', parameters: {} }]);
    expect(withProviderToolNames(wrapped)).toBe(wrapped);
  });
});
