import { Agent, AgentContext, Tool, ToolContext, type AgentPrompt } from '@frontmcp/sdk';

@Tool({
  name: 'customer_contract',
  description: "Reads the customer's contract",
  inputSchema: {},
  authorities: 'admin',
})
class CustomerContractTool extends ToolContext {
  async execute() {
    return { plan: 'enterprise', renewal: '2027-01-01' };
  }
}

/** A model that asks for `customer_contract` once, then answers with what the tool returned. */
const triageModel = {
  completion: async (prompt: AgentPrompt) => {
    const toolMessage = prompt.messages.find((message) => message.role === 'tool');
    if (toolMessage) return { content: `High. Contract: ${toolMessage.content}`, finishReason: 'stop' as const };
    return {
      content: null,
      finishReason: 'tool_calls' as const,
      toolCalls: [{ id: 'contract-1', name: 'customer_contract', arguments: {} }],
    };
  },
};

@Agent({
  name: 'triage',
  description: 'Rates a ticket, reading the customer contract',
  inputSchema: {},
  llm: { adapter: triageModel },
  tools: [CustomerContractTool],
  authorities: 'agent',
})
export default class TriageAgent extends AgentContext {}
