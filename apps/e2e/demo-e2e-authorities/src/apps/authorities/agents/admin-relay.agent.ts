import { z } from '@frontmcp/lazy-zod';
import { Agent, AgentContext, CalledToolError, Tool, ToolContext, type AgentPrompt } from '@frontmcp/sdk';

/** Calls an app tool with `this.callTool()` from inside the agent's private scope. */
@Tool({ name: 'relay', description: 'Calls a tool of the app', inputSchema: { target: z.string() } })
class RelayTool extends ToolContext {
  async execute({ target }: { target: string }) {
    try {
      const result = await this.callTool(target, { action: 'relayed' });
      return { reached: target, result: result.structuredContent ?? result.content };
    } catch (error) {
      if (error instanceof CalledToolError) return { refused: target, code: error.innerCode };
      throw error;
    }
  }
}

/** A model that asks for `relay` once, then answers with what it returned. */
const relayingModel = {
  completion: async (prompt: AgentPrompt) => {
    const last = prompt.messages[prompt.messages.length - 1];
    if (last?.role === 'tool') return { content: last.content, finishReason: 'stop' as const };
    return {
      content: null,
      finishReason: 'tool_calls' as const,
      toolCalls: [{ id: 'relay-1', name: 'relay', arguments: { target: 'admin-only' } }],
    };
  },
};

/** Its tool may call the app's tools, as its model may: `execution.inheritParentTools`. */
@Agent({
  name: 'admin-relay',
  description: 'Relays to the admin-only tool from one of its own tools',
  inputSchema: {},
  llm: { adapter: relayingModel },
  tools: [RelayTool],
  execution: { inheritParentTools: true },
})
export default class AdminRelayAgent extends AgentContext {}
