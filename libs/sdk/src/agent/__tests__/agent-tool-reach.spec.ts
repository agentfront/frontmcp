/**
 * A tool declared in `@Agent({ tools })` calls with `this.callTool()` what the agent's model may call: its agent's
 * own tools, the tools of the scope the agent is registered in under `execution.inheritParentTools`, and the
 * `invoke_<agent>` tools of the agents `swarm` lets it see. Nothing else, by default.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  Agent,
  AgentContext,
  App,
  FlowHooksOf,
  LogLevel,
  Plugin,
  Tool,
  ToolContext,
  type AgentPrompt,
  type FlowCtxOf,
} from '../../common';
import { type DirectMcpServer } from '../../direct/direct.types';
import { CalledToolError } from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

const runs: string[] = [];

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

const answering = { completion: async () => ({ content: 'clerk answered', finishReason: 'stop' as const }) };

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

@Tool({ name: 'order_status', inputSchema: {} })
class OrderStatusTool extends ToolContext {
  async execute() {
    return { status: 'shipped' };
  }
}

@Tool({ name: 'mcp_only_report', inputSchema: {}, availableWhen: { surface: ['mcp'] } })
class HiddenFromAgentsTool extends ToolContext {
  async execute() {
    return { reached: true };
  }
}

@Agent({ name: 'clerk', inputSchema: {}, llm: { adapter: answering } })
class ClerkAgent extends AgentContext {}

@Agent({ name: 'vault', inputSchema: {}, llm: { adapter: answering }, swarm: { isVisible: false } })
class VaultAgent extends AgentContext {}

function relayAgent(name: string, target: string, extra: Record<string, unknown> = {}) {
  @Agent({ name, inputSchema: {}, llm: { adapter: relayingModel(target) }, tools: [RelayTool], ...extra })
  class RelayAgent extends AgentContext {}
  return RelayAgent;
}

const REACH = { execution: { inheritParentTools: true }, swarm: { canSeeOtherAgents: true } };

@Plugin({ name: 'call-audit' })
class CallAuditPlugin {
  @(FlowHooksOf('tools:call-tool').Will('execute'))
  audit(ctx: FlowCtxOf<'tools:call-tool'>) {
    runs.push(ctx.state.tool?.name ?? '?');
  }
}

@App({
  id: 'shop',
  name: 'shop',
  plugins: [CallAuditPlugin],
  tools: [OrderStatusTool, HiddenFromAgentsTool],
  agents: [
    ClerkAgent,
    VaultAgent,
    relayAgent('scoped_app', 'order_status'),
    relayAgent('scoped_agent', 'invoke_clerk'),
    relayAgent('reach_app', 'order_status', REACH),
    relayAgent('reach_agent', 'invoke_clerk', REACH),
    relayAgent('reach_hidden_agent', 'invoke_vault', REACH),
    relayAgent('reach_unlisted', 'invoke_clerk', { swarm: { canSeeOtherAgents: true, visibleAgents: ['vault'] } }),
    relayAgent('reach_surface', 'mcp_only_report', REACH),
  ],
})
class ShopApp {}

describe("this.callTool() from an agent's tool", () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'agent-tool-reach', version: '1.0.0' },
      apps: [ShopApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterAll(async () => {
    await server.dispose();
  });

  beforeEach(() => {
    runs.length = 0;
  });

  const answer = async (agent: string) => {
    const [first] = (await server.callTool(`invoke_${agent}`, {})).content ?? [];
    return JSON.parse(first?.type === 'text' ? first.text : '');
  };

  it("refuses an app tool and another agent by default, as unknown in the agent's scope", async () => {
    await expect(answer('scoped_app')).resolves.toEqual({ refused: 'order_status', code: 'TOOL_NOT_FOUND' });
    await expect(answer('scoped_agent')).resolves.toEqual({ refused: 'invoke_clerk', code: 'TOOL_NOT_FOUND' });
  });

  it("reaches an app tool under execution.inheritParentTools, through the app's tools:call-tool flow", async () => {
    await expect(answer('reach_app')).resolves.toEqual({ reached: 'order_status', result: { status: 'shipped' } });
    expect(runs).toEqual(['invoke_reach_app', 'order_status']);
  });

  it('reaches the invoke_<agent> tool of an agent swarm lets it see', async () => {
    await expect(answer('reach_agent')).resolves.toEqual(
      expect.objectContaining({ reached: 'invoke_clerk', result: expect.anything() }),
    );
    expect(runs).toEqual(['invoke_reach_agent', 'invoke_clerk']);
  });

  it('refuses an agent it does not see: hidden from the swarm, or left out of visibleAgents', async () => {
    await expect(answer('reach_hidden_agent')).resolves.toEqual({ refused: 'invoke_vault', code: 'TOOL_NOT_FOUND' });
    await expect(answer('reach_unlisted')).resolves.toEqual({ refused: 'invoke_clerk', code: 'TOOL_NOT_FOUND' });
  });

  it('refuses an app tool whose availableWhen.surface leaves agents out', async () => {
    await expect(answer('reach_surface')).resolves.toEqual({ refused: 'mcp_only_report', code: 'TOOL_NOT_FOUND' });
  });
});
