/**
 * The LLM formats get tool names their providers accept (`^[a-zA-Z0-9_-]{1,64}$`), and the Direct client maps the
 * name a model calls back with to the MCP name (BC2-045).
 */
import 'reflect-metadata';

import type { Tool as McpTool } from '@frontmcp/protocol';

import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { connect, connectClaude, connectOpenAI } from '../connect';
import {
  formatToolsForPlatform,
  providerToolNamesFor,
  type ClaudeTool,
  type LangChainTool,
  type OpenAITool,
  type VercelAITools,
} from '../llm-platform';

const LONG_NAME = `${'reporting'.repeat(8)}.monthly_summary`;

const tools: McpTool[] = [
  { name: 'tickets.close', inputSchema: { type: 'object', properties: {} } },
  { name: 'tickets_close', inputSchema: { type: 'object', properties: {} } },
  { name: LONG_NAME, inputSchema: { type: 'object', properties: {} } },
];

describe('formatToolsForPlatform tool names', () => {
  const valid = /^[a-zA-Z0-9_-]{1,64}$/;

  it('gives OpenAI, Claude, LangChain and Vercel AI names their providers accept, each distinct', () => {
    const openai = (formatToolsForPlatform(tools, 'openai') as OpenAITool[]).map((tool) => tool.function.name);
    const claude = (formatToolsForPlatform(tools, 'claude') as ClaudeTool[]).map((tool) => tool.name);
    const langchain = (formatToolsForPlatform(tools, 'langchain') as LangChainTool[]).map((tool) => tool.name);
    const vercel = Object.keys(formatToolsForPlatform(tools, 'vercel-ai') as VercelAITools);

    for (const names of [openai, claude, langchain, vercel]) {
      expect(names.every((name) => valid.test(name))).toBe(true);
      expect(new Set(names).size).toBe(3);
      expect(names).toContain('tickets_close');
    }
    expect(openai[0]).not.toBe('tickets_close');
  });

  it('leaves the raw format as MCP names', () => {
    expect((formatToolsForPlatform(tools, 'raw') as McpTool[]).map((tool) => tool.name)).toEqual(
      tools.map((tool) => tool.name),
    );
  });

  it('maps every provider name back to its MCP name', () => {
    const names = providerToolNamesFor(tools, 'openai');

    for (const tool of tools) expect(names.toMcp(names.toProvider(tool.name))).toBe(tool.name);
  });
});

@Tool({ name: 'tickets.close', inputSchema: {} })
class CloseTicketTool extends ToolContext {
  async execute() {
    return { closed: true };
  }
}

@Tool({ name: LONG_NAME, inputSchema: {} })
class MonthlySummaryTool extends ToolContext {
  async execute() {
    return { summary: 'ok' };
  }
}

@Tool({ name: 'tickets_close', inputSchema: {} })
class LateCloseTool extends ToolContext {
  async execute() {
    return { late: true };
  }
}

@Tool({ name: 'add_late_tool', inputSchema: {} })
class AddLateTool extends ToolContext {
  async execute() {
    this.scope.tools.replaceAll([LateCloseTool], this.scope.tools.owner!);
    return { added: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [CloseTicketTool, MonthlySummaryTool, AddLateTool] })
class DeskApp {}

const config: FrontMcpConfigInput = {
  info: { name: 'llm-tool-names', version: '1.0.0' },
  apps: [DeskApp],
  logging: { level: LogLevel.Off },
};

describe('Direct client tool names', () => {
  it('lists OpenAI names and calls a tool by the name the model calls back with', async () => {
    const client = await connectOpenAI(config);
    const listed = (await client.listTools()) as OpenAITool[];
    const names = listed.map((tool) => tool.function.name);
    const longName = names.find((name) => name.startsWith('reporting')) ?? '';
    const closed = await client.callTool('tickets_close', {});
    const summary = await client.callTool(longName, {});
    await client.close();

    expect(names).toContain('tickets_close');
    expect(longName.length).toBeLessThanOrEqual(64);
    expect(JSON.stringify(closed)).toContain('closed');
    expect(JSON.stringify(summary)).toContain('summary');
  });

  it('keeps the name a model was given on its tool when a later list adds a tool under that name', async () => {
    const client = await connectOpenAI(config);
    await client.listTools();
    await client.callTool('add_late_tool', {});
    const relisted = ((await client.listTools()) as OpenAITool[]).map((tool) => tool.function.name);
    const answer = await client.callTool('tickets_close', {});
    const lateName = relisted.find((name) => name.startsWith('tickets_close_')) ?? '';
    const lateAnswer = await client.callTool(lateName, {});
    await client.close();

    expect(JSON.stringify(answer)).toContain('closed');
    expect(relisted.filter((name) => name.startsWith('tickets_close'))).toHaveLength(2);
    expect(JSON.stringify(lateAnswer)).toContain('late');
  });

  it('still takes the MCP name in callTool()', async () => {
    const client = await connectClaude(config);
    await client.listTools();
    const result = await client.callTool('tickets.close', {});
    await client.close();

    expect(JSON.stringify(result)).toContain('closed');
  });

  it('lists MCP names to a raw client', async () => {
    const client = await connect(config);
    const listed = (await client.listTools()) as McpTool[];
    await client.close();

    expect(listed.map((tool) => tool.name)).toEqual(expect.arrayContaining(['tickets.close', LONG_NAME]));
  });
});
