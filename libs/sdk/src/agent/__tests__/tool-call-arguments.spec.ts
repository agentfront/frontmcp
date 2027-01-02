// file: libs/sdk/src/agent/__tests__/tool-call-arguments.spec.ts

import { type AgentCompletion, type AgentCompletionChunk, type AgentLlmAdapter } from '../../common';
import { AnthropicAdapter, OpenAIAdapter } from '../adapters';
import { AgentExecutionLoop } from '../agent-execution-loop';

async function* events(list: unknown[]): AsyncGenerator<unknown> {
  yield* list;
}

const chat = (answer: () => unknown) =>
  new OpenAIAdapter({ model: 'm', client: { chat: { completions: { create: async () => answer() } } } as never });
const responses = (answer: () => unknown) =>
  new OpenAIAdapter({
    model: 'm',
    api: 'responses',
    client: { chat: { completions: { create: jest.fn() } }, responses: { create: async () => answer() } } as never,
  });
const anthropic = (answer: () => unknown) =>
  new AnthropicAdapter({ model: 'm', client: { messages: { create: async () => answer() } } as never });

const ask = { system: 'x', messages: [{ role: 'user' as const, content: 'hi' }] };

async function streamed(adapter: AgentLlmAdapter): Promise<AgentCompletion> {
  let last: AgentCompletionChunk | undefined;
  for await (const chunk of adapter.streamCompletion?.(ask) ?? []) last = chunk;
  return last?.completion as AgentCompletion;
}

/** One reply with the calls `read(args)` for each text, ended for the provider's reason, through every adapter. */
type Reply = (texts: string[], end: 'done' | 'cut') => Promise<AgentCompletion>;

const REPLIES: Record<string, Reply> = {
  'OpenAI chat': (texts, end) =>
    chat(() => ({
      choices: [
        {
          message: {
            content: null,
            tool_calls: texts.map((text, i) => ({ id: `c${i}`, function: { name: 'read', arguments: text } })),
          },
          finish_reason: end === 'cut' ? 'length' : 'tool_calls',
        },
      ],
    })).completion(ask),
  'OpenAI chat stream': (texts, end) =>
    streamed(
      chat(() =>
        events([
          ...texts.map((text, index) => ({
            choices: [
              { delta: { tool_calls: [{ index, id: `c${index}`, function: { name: 'read', arguments: text } }] } },
            ],
          })),
          { choices: [{ delta: {}, finish_reason: end === 'cut' ? 'length' : 'tool_calls' }] },
        ]),
      ),
    ),
  'OpenAI responses': (texts, end) =>
    responses(() => ({
      id: 'r',
      status: end === 'cut' ? 'incomplete' : 'completed',
      output: texts.map((text, i) => ({ type: 'function_call', call_id: `c${i}`, name: 'read', arguments: text })),
    })).completion(ask),
  'OpenAI responses stream': (texts, end) =>
    streamed(
      responses(() =>
        events([
          ...texts.flatMap((delta, output_index) => [
            {
              type: 'response.output_item.added',
              output_index,
              item: { type: 'function_call', call_id: `c${output_index}`, name: 'read' },
            },
            { type: 'response.function_call_arguments.delta', output_index, delta },
          ]),
          end === 'cut'
            ? {
                type: 'response.incomplete',
                response: {
                  status: 'incomplete',
                  incomplete_details: { reason: 'max_output_tokens' },
                  usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
                },
              }
            : { type: 'response.completed', response: { status: 'completed' } },
        ]),
      ),
    ),
  'Anthropic stream': (texts, end) =>
    streamed(
      anthropic(() =>
        events([
          ...texts.flatMap((partial_json, index) => [
            { type: 'content_block_start', index, content_block: { type: 'tool_use', id: `c${index}`, name: 'read' } },
            { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } },
            { type: 'content_block_stop', index },
          ]),
          { type: 'message_delta', delta: { stop_reason: end === 'cut' ? 'max_tokens' : 'tool_use' } },
        ]),
      ),
    ),
};

const unreadable = { arguments: {}, argumentsError: expect.any(String) };

describe('the arguments of a tool call of the model', () => {
  describe.each(Object.entries(REPLIES))('%s', (_name, reply) => {
    it('are the object the model wrote, and empty when it wrote nothing', async () => {
      const { toolCalls } = await reply(['{"id":1}', ''], 'done');
      expect(toolCalls).toEqual([
        { id: 'c0', name: 'read', arguments: { id: 1 } },
        { id: 'c1', name: 'read', arguments: {} },
      ]);
    });

    it.each(['{"id":', '[1]', 'null', '"text"'])('are marked as unreadable when they are %s', async (text) => {
      const { toolCalls } = await reply([text, '{"id":2}'], 'done');
      expect(toolCalls).toEqual([
        { id: 'c0', name: 'read', ...unreadable },
        { id: 'c1', name: 'read', arguments: { id: 2 } },
      ]);
    });

    it('are marked as unreadable in the last call of a reply that reached its token limit', async () => {
      const { toolCalls } = await reply(['{"id":1}', '{"id":2}'], 'cut');
      expect(toolCalls).toEqual([
        { id: 'c0', name: 'read', arguments: { id: 1 } },
        { id: 'c1', name: 'read', ...unreadable },
      ]);
    });
  });

  it('are marked in the last call of an Anthropic message that reached its token limit', async () => {
    const content = [
      { type: 'tool_use', id: 'c0', name: 'read', input: { id: 1 } },
      { type: 'tool_use', id: 'c1', name: 'read', input: {} },
    ];
    const whole = await anthropic(() => ({ content, stop_reason: 'tool_use' })).completion(ask);
    expect(whole.toolCalls).toEqual([
      { id: 'c0', name: 'read', arguments: { id: 1 } },
      { id: 'c1', name: 'read', arguments: {} },
    ]);
    const cut = await anthropic(() => ({ content, stop_reason: 'max_tokens' })).completion(ask);
    expect(cut.toolCalls).toEqual([
      { id: 'c0', name: 'read', arguments: { id: 1 } },
      { id: 'c1', name: 'read', ...unreadable },
    ]);
  });

  it('are marked when an OpenAI stream breaks off before they arrive', async () => {
    const call = { index: 0, id: 'c0', function: { name: 'read' } };
    const completion = await streamed(chat(() => events([{ choices: [{ delta: { tool_calls: [call] } }] }])));
    expect(completion.toolCalls).toEqual([{ id: 'c0', name: 'read', ...unreadable }]);
  });

  it('reports the usage of a streamed reply of the Responses API that reached its token limit', async () => {
    const { usage } = await REPLIES['OpenAI responses stream'](['{}'], 'cut');
    expect(usage).toEqual({ promptTokens: 1, completionTokens: 2, totalTokens: 3 });
  });
});

describe('the agent loop and a tool call whose arguments could not be read', () => {
  const calls = [
    { id: 'c0', name: 'read', arguments: { id: 1 } },
    { id: 'c1', name: 'read', arguments: {}, argumentsError: 'its arguments are not a JSON object' },
  ];

  function loopOf() {
    const warn = jest.fn();
    const completion = jest
      .fn()
      .mockResolvedValueOnce({ content: null, finishReason: 'tool_calls', toolCalls: calls })
      .mockResolvedValue({ content: 'done', finishReason: 'stop' });
    const loop = new AgentExecutionLoop({
      adapter: { completion },
      systemInstructions: 'x',
      tools: [],
      logger: { warn, debug: jest.fn() } as never,
    });
    return { loop, warn };
  }

  it('answers it to the model as failed, and runs the other calls', async () => {
    const { loop, warn } = loopOf();
    const executor = jest.fn().mockResolvedValue('ok');
    const result = await loop.run('go', executor);

    expect(executor.mock.calls).toEqual([['read', { id: 1 }]]);
    expect(result).toMatchObject({ success: true, content: 'done' });
    expect(result.messages.filter((message) => message.role === 'tool').map((message) => message.content)).toEqual([
      'ok',
      '{"error":"The tool was not run: its arguments are not a JSON object. Send the whole call again."}',
    ]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('raise llm.maxTokens'));
  });

  it('does the same when it streams', async () => {
    const { loop } = loopOf();
    const executor = jest.fn().mockResolvedValue('ok');
    const ends: unknown[] = [];
    for await (const event of loop.runStreaming('go', executor)) if (event.type === 'tool_end') ends.push(event.error);

    expect(executor).toHaveBeenCalledTimes(1);
    expect(ends).toEqual([undefined, expect.objectContaining({ message: expect.stringContaining('not run') })]);
  });
});
