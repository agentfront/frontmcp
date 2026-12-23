import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  Agent,
  AgentContext,
  App,
  FrontMcpInstance,
  LogLevel,
  Tool,
  ToolContext,
  type AgentPrompt,
  type DirectMcpServer,
} from '../../index';

/**
 * The tools an agent runs directly (`execution.useToolFlow: false`) get their arguments as their `inputSchema` gives
 * them, as the tools of any other agent do.
 */

const received: unknown[] = [];

@Tool({
  name: 'find_flights',
  description: 'Find flights',
  inputSchema: { to: z.string().trim().toUpperCase(), seats: z.number().default(1) },
})
class FindFlightsTool extends ToolContext {
  async execute(input: { to: string; seats: number }) {
    received.push(input);
    return { found: 3 };
  }
}

/** A model that calls `find_flights` with the arguments its input gives, then answers with what the tool returned. */
const scriptedModel = {
  completion: async (prompt: AgentPrompt) => {
    const last = prompt.messages[prompt.messages.length - 1];
    if (last?.role === 'tool') {
      return { content: JSON.stringify({ toolSaid: last.content }), finishReason: 'stop' as const };
    }
    const { args } = JSON.parse(prompt.messages[0]?.content ?? '{}') as { args: Record<string, unknown> };
    return {
      content: null,
      finishReason: 'tool_calls' as const,
      toolCalls: [{ id: 'call', name: 'find_flights', arguments: args }],
    };
  },
};

@Agent({
  name: 'travel_desk',
  description: 'Finds flights',
  inputSchema: { args: z.record(z.string(), z.unknown()) },
  llm: { adapter: scriptedModel },
  tools: [FindFlightsTool],
  execution: { useToolFlow: false },
})
class TravelDeskAgent extends AgentContext {}

@App({ id: 'travel', name: 'Travel', agents: [TravelDeskAgent] })
class TravelApp {}

describe('a tool an agent runs directly (useToolFlow: false)', () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'agent-direct-tools', version: '1.0.0' },
      apps: [TravelApp],
      logging: { level: LogLevel.Off },
    });
  });

  beforeEach(() => {
    received.length = 0;
  });

  afterAll(async () => {
    await server.dispose();
  });

  it('gets the arguments its inputSchema gives, with its transforms and defaults', async () => {
    const result = await server.callTool('invoke_travel_desk', { args: { to: ' lis ', cabin: 'any' } });

    expect(received).toEqual([{ to: 'LIS', seats: 1 }]);
    expect(JSON.stringify(result.structuredContent)).toContain('found');
  });

  it('answers the model with the fields its inputSchema refuses', async () => {
    const result = await server.callTool('invoke_travel_desk', { args: { to: 'LIS', seats: 'two' } });

    const answer = JSON.stringify(result.structuredContent);
    expect(answer).toContain('Invalid tool input');
    expect(answer).toContain('seats');
  });
});
