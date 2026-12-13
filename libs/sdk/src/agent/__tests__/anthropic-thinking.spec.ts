/**
 * `AnthropicAdapter` and models that think (BC2-049). By default a reply's `thinking` blocks are kept and sent back
 * with the tool results, and a request refused because of `temperature` is sent again without it.
 * `keepThinking: false` drops the blocks and lets the refusal fail the request, as 1.x did, with no warning.
 * A client of `@anthropic-ai/sdk` 1.x, whose API version refuses `temperature` on every model, never gets it.
 */
import 'reflect-metadata';

import { frontMcpAgentMetadataSchema, type AgentPrompt } from '../../common';
import { AnthropicAdapter } from '../adapters';
import { AgentExecutionLoop } from '../agent-execution-loop';

const MODEL = 'claude-opus-5-5';
const thinkingBlock = { type: 'thinking', thinking: 'The user wants the weather; call the tool.', signature: 'sig-1' };
const redactedBlock = { type: 'redacted_thinking', data: 'opaque' };
const toolUse = { type: 'tool_use', id: 'call-1', name: 'weather', input: { city: 'Paris' } };

/** A client whose first reply thinks and calls `weather`, and whose second answers. */
function thinkingClient() {
  const create = jest
    .fn()
    .mockResolvedValueOnce({
      content: [thinkingBlock, redactedBlock, toolUse],
      stop_reason: 'tool_use',
      usage: { input_tokens: 10, output_tokens: 5 },
    })
    .mockResolvedValue({
      content: [{ type: 'text', text: 'Sunny' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 20, output_tokens: 2 },
    });
  return { client: { messages: { create } }, create };
}

/** Runs one agent loop over the adapter and returns the assistant turn of the second request. */
async function secondRequestAssistantTurn(adapter: AnthropicAdapter, create: jest.Mock) {
  const loop = new AgentExecutionLoop({ adapter, systemInstructions: 'x', tools: [] });
  const result = await loop.run('Weather in Paris?', async () => ({ forecast: 'sunny' }));
  expect(result.success).toBe(true);
  expect(create).toHaveBeenCalledTimes(2);
  const messages = create.mock.calls[1][0].messages as Array<{ role: string; content: unknown }>;
  return messages.find((message) => message.role === 'assistant');
}

function refusingTemperature() {
  return Object.assign(new Error('400 temperature is not supported for this model'), { status: 400 });
}

const prompt: AgentPrompt = { messages: [{ role: 'user', content: 'Hi' }] };

describe('AnthropicAdapter and thinking', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  describe('by default', () => {
    it('keeps the thinking blocks and sends them back first, unchanged, with the tool results', async () => {
      const { client, create } = thinkingClient();
      const adapter = new AnthropicAdapter({ model: MODEL, client: client as never });

      const assistant = await secondRequestAssistantTurn(adapter, create);

      expect(assistant?.content).toEqual([thinkingBlock, redactedBlock, toolUse]);
      expect(warn).not.toHaveBeenCalled();
    });

    it('returns the blocks on the completion', async () => {
      const { client } = thinkingClient();
      const adapter = new AnthropicAdapter({ model: MODEL, client: client as never });

      const completion = await adapter.completion(prompt);

      expect(completion.thinking).toEqual([thinkingBlock, redactedBlock]);
      expect(completion.toolCalls).toEqual([{ id: 'call-1', name: 'weather', arguments: { city: 'Paris' } }]);
    });

    it('assembles the blocks of a streamed reply', async () => {
      const events = [
        { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Call ' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'the tool.' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-2' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'opaque' } },
        { type: 'content_block_stop', index: 1 },
        { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'call-2', name: 'weather' } },
        { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"city":"Oslo"}' } },
        { type: 'content_block_stop', index: 2 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } },
        { type: 'message_stop' },
      ];
      const create = jest.fn().mockResolvedValue({
        [Symbol.asyncIterator]: async function* () {
          for (const event of events) yield event;
        },
      });
      const adapter = new AnthropicAdapter({
        model: MODEL,
        client: { messages: { create } } as never,
      });

      let done: unknown;
      for await (const chunk of adapter.streamCompletion(prompt)) if (chunk.type === 'done') done = chunk.completion;

      expect(done).toMatchObject({
        finishReason: 'tool_calls',
        thinking: [
          { type: 'thinking', thinking: 'Call the tool.', signature: 'sig-2' },
          { type: 'redacted_thinking', data: 'opaque' },
        ],
        toolCalls: [{ id: 'call-2', name: 'weather', arguments: { city: 'Oslo' } }],
      });
    });

    it('resends a request refused because of temperature without it, and leaves it out from then on', async () => {
      const create = jest
        .fn()
        .mockRejectedValueOnce(refusingTemperature())
        .mockResolvedValue({ content: [{ type: 'text', text: 'Hi' }], stop_reason: 'end_turn', usage: undefined });
      const adapter = new AnthropicAdapter({
        model: MODEL,
        client: { messages: { create } } as never,
        temperature: 0.2,
      });

      await expect(adapter.completion(prompt)).resolves.toMatchObject({ content: 'Hi' });
      await adapter.completion(prompt);

      expect(create).toHaveBeenCalledTimes(3);
      expect(create.mock.calls[0][0].temperature).toBe(0.2);
      expect(create.mock.calls[1][0]).not.toHaveProperty('temperature');
      expect(create.mock.calls[2][0]).not.toHaveProperty('temperature');
      expect(warn).not.toHaveBeenCalled();
    });

    it('leaves temperature out of the outer retry of a resent request that failed for another reason', async () => {
      const create = jest
        .fn()
        .mockRejectedValueOnce(refusingTemperature())
        .mockRejectedValueOnce(Object.assign(new Error('500 overloaded'), { status: 500 }))
        .mockResolvedValue({ content: [{ type: 'text', text: 'Hi' }], stop_reason: 'end_turn', usage: undefined });
      const adapter = new AnthropicAdapter({
        model: MODEL,
        client: { messages: { create } } as never,
        temperature: 0.2,
        maxRetries: 2,
      });
      jest.spyOn(adapter as unknown as { sleep(ms: number): Promise<void> }, 'sleep').mockResolvedValue(undefined);

      await expect(adapter.completion(prompt)).resolves.toMatchObject({ content: 'Hi' });

      expect(create).toHaveBeenCalledTimes(3);
      expect(create.mock.calls[0][0].temperature).toBe(0.2);
      expect(create.mock.calls[1][0]).not.toHaveProperty('temperature');
      expect(create.mock.calls[2][0]).not.toHaveProperty('temperature');
    });

    it('leaves temperature out from the first request of an @anthropic-ai/sdk 1.x client, whose API refuses it', async () => {
      const create = jest
        .fn()
        .mockResolvedValue({ content: [{ type: 'text', text: 'Hi' }], stop_reason: 'end_turn', usage: undefined });
      const client = { messages: { create }, getUserAgent: () => 'Anthropic/JS 1.20.0' };
      const adapter = new AnthropicAdapter({ model: MODEL, client: client as never, temperature: 0.2 });

      await expect(adapter.completion(prompt)).resolves.toMatchObject({ content: 'Hi' });

      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0]).not.toHaveProperty('temperature');
    });

    it('sends temperature to an @anthropic-ai/sdk 0.x client', async () => {
      const create = jest
        .fn()
        .mockResolvedValue({ content: [{ type: 'text', text: 'Hi' }], stop_reason: 'end_turn', usage: undefined });
      const client = { messages: { create }, getUserAgent: () => 'Anthropic/JS 0.104.1' };
      const adapter = new AnthropicAdapter({ model: MODEL, client: client as never, temperature: 0.2 });

      await adapter.completion(prompt);

      expect(create.mock.calls[0][0].temperature).toBe(0.2);
    });

    it('still fails on another 400', async () => {
      const create = jest
        .fn()
        .mockRejectedValue(Object.assign(new Error('400 messages: field required'), { status: 400 }));
      const adapter = new AnthropicAdapter({
        model: MODEL,
        client: { messages: { create } } as never,
        temperature: 0.2,
      });

      await expect(adapter.completion(prompt)).rejects.toThrow('field required');
      expect(create).toHaveBeenCalledTimes(1);
    });
  });

  describe('with keepThinking: false', () => {
    it('drops the thinking blocks, with no warning', async () => {
      const { client, create } = thinkingClient();
      const adapter = new AnthropicAdapter({ model: MODEL, client: client as never, keepThinking: false });

      const assistant = await secondRequestAssistantTurn(adapter, create);

      expect(assistant?.content).toEqual([toolUse]);
      expect(warn).not.toHaveBeenCalled();
    });

    it('sends temperature and fails when it is refused, with no warning', async () => {
      const create = jest.fn().mockRejectedValue(refusingTemperature());
      const adapter = new AnthropicAdapter({
        model: MODEL,
        client: { messages: { create } } as never,
        temperature: 0.2,
        keepThinking: false,
      });

      await expect(adapter.completion(prompt)).rejects.toThrow('temperature');

      expect(create.mock.calls[0][0].temperature).toBe(0.2);
      expect(create).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    });

    it('sends temperature to an @anthropic-ai/sdk 1.x client too', async () => {
      const create = jest.fn().mockRejectedValue(refusingTemperature());
      const client = { messages: { create }, getUserAgent: () => 'Anthropic/JS 1.20.0' };
      const adapter = new AnthropicAdapter({
        model: MODEL,
        client: client as never,
        temperature: 0.2,
        keepThinking: false,
      });

      await expect(adapter.completion(prompt)).rejects.toThrow('temperature');
      expect(create.mock.calls[0][0].temperature).toBe(0.2);
    });
  });

  it('takes keepThinking in the provider shorthand of @Agent', () => {
    const parsed = frontMcpAgentMetadataSchema.parse({
      name: 'thinker',
      llm: { provider: 'anthropic', model: MODEL, apiKey: 'sk-ant-test', keepThinking: false },
    });
    expect(parsed.llm).toMatchObject({ keepThinking: false });
  });
});
