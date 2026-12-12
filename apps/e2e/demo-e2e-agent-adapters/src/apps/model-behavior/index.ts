import { z } from '@frontmcp/lazy-zod';
import {
  Agent,
  AgentContext,
  AnthropicAdapter,
  App,
  OpenAIAdapter,
  Provider,
  Tool,
  ToolContext,
  type AgentLlmAdapter,
} from '@frontmcp/sdk';

import { GetDataTool } from '../agent-adapters/tools/get-data.tool';
import {
  createTemperatureRefusingAnthropicMock,
  createThinkingAnthropicMock,
  createTruncatingOpenAIMock,
  createUnauthorizedOpenAIMock,
  modelCalls,
  startMessagesApiMock,
} from './mocks';

const query = { query: z.string().describe('The query to process') };

/** A model adapter declared as a provider, which the agent names by its class. */
@Provider({ name: 'class-token-model' })
export class ClassTokenModel implements AgentLlmAdapter {
  async completion() {
    return { content: 'answered by the provider class', finishReason: 'stop' as const };
  }
}

@Agent({
  id: 'class-token-agent',
  name: 'class-token-agent',
  description: 'Agent whose llm is a provider class token',
  inputSchema: query,
  llm: ClassTokenModel,
  providers: [ClassTokenModel],
})
export class ClassTokenAgent extends AgentContext {}

@Agent({
  id: 'unauthorized-agent',
  name: 'unauthorized-agent',
  description: 'Agent whose model rejects its key with a 401',
  inputSchema: query,
  llm: {
    adapter: new OpenAIAdapter({ model: 'gpt-4o', api: 'chat', client: createUnauthorizedOpenAIMock() as never }),
  },
})
export class UnauthorizedAgent extends AgentContext {}

@Agent({
  id: 'truncated-agent',
  name: 'truncated-agent',
  description: 'Agent whose model reply stops at the token limit',
  inputSchema: query,
  llm: { adapter: new OpenAIAdapter({ model: 'gpt-4o', api: 'chat', client: createTruncatingOpenAIMock() as never }) },
})
export class TruncatedAgent extends AgentContext {}

@Agent({
  id: 'thinking-default-agent',
  name: 'thinking-default-agent',
  description: 'Agent on a model that thinks, with the default adapter options',
  inputSchema: query,
  llm: {
    adapter: new AnthropicAdapter({
      model: 'claude-mock',
      client: createThinkingAnthropicMock('thinking-default') as never,
    }),
  },
  tools: [GetDataTool],
})
export class ThinkingDefaultAgent extends AgentContext {}

@Agent({
  id: 'thinking-off-agent',
  name: 'thinking-off-agent',
  description: 'Agent on a model that thinks, with keepThinking: false',
  inputSchema: query,
  llm: {
    adapter: new AnthropicAdapter({
      model: 'claude-mock',
      client: createThinkingAnthropicMock('thinking-off') as never,
      keepThinking: false,
    }),
  },
  tools: [GetDataTool],
})
export class ThinkingOffAgent extends AgentContext {}

@Agent({
  id: 'temperature-default-agent',
  name: 'temperature-default-agent',
  description: 'Agent that sets temperature on a model that refuses it, with the default adapter options',
  inputSchema: query,
  llm: {
    adapter: new AnthropicAdapter({
      model: 'claude-mock',
      client: createTemperatureRefusingAnthropicMock('temperature-default') as never,
      temperature: 0.2,
    }),
  },
})
export class TemperatureDefaultAgent extends AgentContext {}

@Agent({
  id: 'temperature-off-agent',
  name: 'temperature-off-agent',
  description: 'Agent that sets temperature on a model that refuses it, with keepThinking: false',
  inputSchema: query,
  llm: {
    adapter: new AnthropicAdapter({
      model: 'claude-mock',
      client: createTemperatureRefusingAnthropicMock('temperature-off') as never,
      temperature: 0.2,
      keepThinking: false,
    }),
  },
})
export class TemperatureOffAgent extends AgentContext {}

/** The Anthropic adapter with an API key: it builds its own `@anthropic-ai/sdk` client, pointed at a local API. */
@Provider({ name: 'anthropic-sdk-model' })
export class AnthropicSdkModel implements AgentLlmAdapter {
  private adapter: AnthropicAdapter | undefined;

  async completion(...args: Parameters<AgentLlmAdapter['completion']>) {
    const baseUrl = await startMessagesApiMock('anthropic-sdk');
    this.adapter ??= new AnthropicAdapter({ model: 'claude-mock', apiKey: 'sk-ant-e2e', baseUrl, temperature: 0.2 });
    return this.adapter.completion(...args);
  }
}

@Agent({
  id: 'anthropic-sdk-agent',
  name: 'anthropic-sdk-agent',
  description: 'Agent that sets temperature, on the client the adapter builds from the installed @anthropic-ai/sdk',
  inputSchema: query,
  llm: AnthropicSdkModel,
  providers: [AnthropicSdkModel],
})
export class AnthropicSdkAgent extends AgentContext {}

@Tool({
  name: 'model-calls',
  description: 'How many requests each mock model received',
  inputSchema: {},
  outputSchema: { calls: z.record(z.string(), z.number()) },
})
export class ModelCallsTool extends ToolContext {
  async execute() {
    return { calls: { ...modelCalls } };
  }
}

@App({
  name: 'Model Behavior',
  description: 'Agents whose mock models exercise adapter behavior',
  agents: [
    ClassTokenAgent,
    UnauthorizedAgent,
    TruncatedAgent,
    ThinkingDefaultAgent,
    ThinkingOffAgent,
    TemperatureDefaultAgent,
    TemperatureOffAgent,
    AnthropicSdkAgent,
  ],
  tools: [ModelCallsTool],
})
export class ModelBehaviorApp {}
