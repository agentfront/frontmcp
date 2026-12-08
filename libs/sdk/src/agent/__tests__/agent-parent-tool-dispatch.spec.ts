/**
 * A tool of an agent's that calls a tool of the scope the agent is registered in (`execution.inheritParentTools`,
 * `swarm`) runs the very tool the agent's model is offered under that name, by its full name too, and meets the
 * checks the model's own call meets: the agent surface, and an anonymous caller's `publicAccess`.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { Agent, AgentContext, App, LogLevel, Tool, ToolContext, type AgentPrompt } from '../../common';
import { type DirectMcpServer } from '../../direct/direct.types';
import { CalledToolError } from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

/** An LLM that calls `relay` once with `target`, then answers with what it returned. */
function relayingModel(target: string) {
  return {
    completion: async (prompt: AgentPrompt) => {
      const last = prompt.messages[prompt.messages.length - 1];
      if (last?.role === 'tool') return { content: last.content, finishReason: 'stop' as const };
      return {
        content: null,
        finishReason: 'tool_calls' as const,
        toolCalls: [{ id: 'relay-call', name: 'relay', arguments: { target } }],
      };
    },
  };
}

@Tool({ name: 'relay', inputSchema: { target: z.string() } })
class RelayTool extends ToolContext {
  async execute({ target }: { target: string }) {
    try {
      const result = await this.callTool(target, {});
      return { reached: target, result: result.structuredContent ?? result.content };
    } catch (error) {
      if (error instanceof CalledToolError) return { refused: target, code: error.innerCode };
      throw error;
    }
  }
}

function getOrder(from: string, surface: Array<'mcp' | 'agent'>) {
  @Tool({ name: 'get_order', inputSchema: {}, availableWhen: { surface } })
  class GetOrderTool extends ToolContext {
    async execute() {
      return { from };
    }
  }
  return GetOrderTool;
}

function relayAgent(name: string, target: string) {
  @Agent({
    name,
    inputSchema: {},
    llm: { adapter: relayingModel(target) },
    tools: [RelayTool],
    execution: { inheritParentTools: true },
  })
  class RelayAgent extends AgentContext {}
  return RelayAgent;
}

@App({ id: 'orders_mcp', name: 'Orders MCP', tools: [getOrder('orders_mcp', ['mcp'])] })
class OrdersMcpApp {}

@App({
  id: 'orders_agent',
  name: 'Orders Agent',
  tools: [getOrder('orders_agent', ['agent'])],
  agents: [
    relayAgent('bare', 'get_order'),
    relayAgent('qualified', 'orders_agent.get_order'),
    relayAgent('excluded', 'orders_mcp.get_order'),
  ],
})
class OrdersAgentApp {}

describe("an agent tool's call of a parent-scope tool", () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'agent-parent-tool-dispatch', version: '1.0.0' },
      apps: [OrdersMcpApp, OrdersAgentApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterAll(async () => {
    await server.dispose();
  });

  const answer = async (agent: string) => {
    const [first] = (await server.callTool(`invoke_${agent}`, {})).content ?? [];
    return JSON.parse(first?.type === 'text' ? first.text : '');
  };

  it('runs the tool the model is offered under a bare name, not another tool of that name', async () => {
    await expect(answer('bare')).resolves.toEqual({ reached: 'get_order', result: { from: 'orders_agent' } });
  });

  it('runs the offered tool by its full name', async () => {
    await expect(answer('qualified')).resolves.toEqual({
      reached: 'orders_agent.get_order',
      result: { from: 'orders_agent' },
    });
  });

  it('refuses a tool of that name the model is not offered', async () => {
    await expect(answer('excluded')).resolves.toEqual({ refused: 'orders_mcp.get_order', code: 'TOOL_NOT_FOUND' });
  });
});

@Tool({ name: 'search', inputSchema: {} })
class SearchTool extends ToolContext {
  async execute() {
    return { found: true };
  }
}

@Tool({ name: 'delete_ticket', inputSchema: {} })
class DeleteTicketTool extends ToolContext {
  async execute() {
    return { deleted: true };
  }
}

@App({
  id: 'desk',
  name: 'Desk',
  tools: [SearchTool, DeleteTicketTool],
  agents: [relayAgent('helper', 'delete_ticket')],
})
class DeskApp {}

describe("an anonymous caller's publicAccess on an agent tool's parent-scope call", () => {
  const servers: TestFetchServer[] = [];

  afterAll(async () => {
    await disposeServers(servers);
  });

  it('refuses a tool publicAccess leaves out, as it refuses the model calling it', async () => {
    const server = await createTestFetchServer({
      info: { name: 'desk', version: '1.0.0' },
      apps: [DeskApp],
      auth: { mode: 'public', publicAccess: { tools: ['search', 'invoke_helper'], prompts: [] } },
    });
    servers.push(server);
    const { message } = await rpc20260728(server.handler, 'tools/call', { name: 'invoke_helper', arguments: {} });

    expect(message.result?.['structuredContent']).toEqual({ refused: 'delete_ticket', code: 'PUBLIC_ACCESS_DENIED' });
  });
});
