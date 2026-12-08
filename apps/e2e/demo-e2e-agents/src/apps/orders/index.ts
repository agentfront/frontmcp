import { z } from '@frontmcp/lazy-zod';
import { Agent, AgentContext, App, CalledToolError, Tool, ToolContext, type AgentPrompt } from '@frontmcp/sdk';

function getOrderTool(from: string, surface: Array<'mcp' | 'agent'>) {
  @Tool({
    name: 'get_order',
    description: `The order, as ${from} sees it`,
    inputSchema: {},
    availableWhen: { surface },
  })
  class GetOrderTool extends ToolContext {
    async execute() {
      return { from };
    }
  }
  return GetOrderTool;
}

/** Calls a tool of the scope the agent is registered in with `this.callTool()`. */
@Tool({ name: 'relay', description: 'Calls a tool by name', inputSchema: { target: z.string() } })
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

/** A model that asks for `relay` with `target` once, then answers with what it returned. */
function relayingModel(target: string) {
  return {
    completion: async (prompt: AgentPrompt) => {
      const last = prompt.messages[prompt.messages.length - 1];
      if (last?.role === 'tool') return { content: last.content, finishReason: 'stop' as const };
      return {
        content: null,
        finishReason: 'tool_calls' as const,
        toolCalls: [{ id: 'relay-1', name: 'relay', arguments: { target } }],
      };
    },
  };
}

function relayAgent(name: string, target: string) {
  @Agent({
    name,
    description: `Relays to ${target} from one of its own tools`,
    inputSchema: {},
    llm: { adapter: relayingModel(target) },
    tools: [RelayTool],
    execution: { inheritParentTools: true },
  })
  class RelayAgent extends AgentContext {}
  return RelayAgent;
}

/** A `get_order` only MCP clients are offered. */
@App({ id: 'orders-desk', name: 'Orders Desk', tools: [getOrderTool('orders-desk', ['mcp'])] })
export class OrdersDeskApp {}

/** A `get_order` only agents are offered, and agents whose tools call a parent tool by name. */
@App({
  id: 'orders-agent',
  name: 'Orders Agent',
  tools: [getOrderTool('orders-agent', ['agent'])],
  agents: [
    relayAgent('order-relay', 'get_order'),
    relayAgent('order-relay-qualified', 'orders-agent.get_order'),
    relayAgent('order-relay-excluded', 'orders-desk.get_order'),
  ],
})
export class OrdersAgentApp {}
