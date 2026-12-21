/**
 * A server whose agent has a tool that asks for approval while no approval plugin is installed, so startup refuses
 * it and names the tool (e2e/agent-startup-labels.e2e.spec.ts).
 */
import { z } from '@frontmcp/lazy-zod';
import { Agent, AgentContext, App, FrontMcp, LogLevel, Tool, ToolContext, type AgentLlmAdapter } from '@frontmcp/sdk';

const idleModel: AgentLlmAdapter = {
  async completion() {
    return { content: 'done', finishReason: 'stop' };
  },
};

// `approval` is typed only where @frontmcp/plugin-approval is imported
const APPROVAL: Record<string, unknown> = { approval: true };

@Tool({ name: 'issue_refund', inputSchema: { id: z.string() }, ...APPROVAL })
class IssueRefundTool extends ToolContext {
  async execute({ id }: { id: string }) {
    return { refunded: id };
  }
}

@Agent({
  name: 'refunds',
  description: 'Refunds an order',
  inputSchema: { id: z.string() },
  llm: { adapter: idleModel },
  tools: [IssueRefundTool],
})
class RefundsAgent extends AgentContext {}

@App({ id: 'desk', name: 'Desk', agents: [RefundsAgent] })
class DeskApp {}

@FrontMcp({
  info: { name: 'Demo E2E Unenforced Agent Tool', version: '0.1.0' },
  apps: [DeskApp],
  logging: { level: LogLevel.Warn },
  http: { port: parseInt(process.env['PORT'] ?? '3102', 10) },
  auth: { mode: 'public' },
})
export default class Server {}
