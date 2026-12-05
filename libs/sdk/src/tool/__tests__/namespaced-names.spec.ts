/**
 * 2.0 (BC2-045): a namespaced or owner-prefixed name a client sees joins its parts with `.`, and a tool name longer
 * than the 128 characters MCP allows stops startup.
 */
import 'reflect-metadata';

import { App, LogLevel, Prompt, PromptContext, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { connect } from '../../direct/connect';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

function lookupTool(app: string) {
  @Tool({ name: 'lookup', inputSchema: {} })
  class LookupTool extends ToolContext {
    async execute() {
      return { app };
    }
  }
  return LookupTool;
}

@Prompt({ name: 'summary', arguments: [] })
class CrmSummaryPrompt extends PromptContext {
  async execute() {
    return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text: 'crm summary' } }] };
  }
}

@Prompt({ name: 'summary', arguments: [] })
class ErpSummaryPrompt extends PromptContext {
  async execute() {
    return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text: 'erp summary' } }] };
  }
}

@App({ id: 'crm', name: 'CRM', tools: [lookupTool('crm')], prompts: [CrmSummaryPrompt] })
class CrmApp {}

@App({ id: 'erp', name: 'ERP', tools: [lookupTool('erp')], prompts: [ErpSummaryPrompt] })
class ErpApp {}

const config: FrontMcpConfigInput = {
  info: { name: 'namespaced-names', version: '1.0.0' },
  apps: [CrmApp, ErpApp],
  logging: { level: LogLevel.Off },
};

describe('owner-prefixed names', () => {
  it('lists two tools of one name as app.name, and calls each by that name', async () => {
    const client = await connect(config);
    const tools = (await client.listTools()) as Array<{ name: string }>;
    const crm = (await client.callTool('crm.lookup', {})) as { structuredContent?: unknown };
    // The 1.x name is an unknown tool now: -32602 (#1704)
    const old = await client.callTool('crm:lookup', {}).catch((error: unknown) => error);
    await client.close();

    expect(tools.map((tool) => tool.name).sort()).toEqual(['crm.lookup', 'erp.lookup']);
    expect(crm.structuredContent).toEqual({ app: 'crm' });
    expect(old).toMatchObject({ code: -32602 });
  });

  it('lists two prompts of one name as app.name, and gets each by that name', async () => {
    const server = await FrontMcpInstance.createDirect(config);
    const { prompts } = await server.listPrompts();
    const erp = await server.getPrompt('erp.summary', {});
    await server.dispose();

    expect(prompts.map((prompt) => prompt.name).sort()).toEqual(['crm.summary', 'erp.summary']);
    expect(JSON.stringify(erp.messages)).toContain('erp summary');
  });
});

describe('tool name length', () => {
  function serverWithToolNamed(name: string): FrontMcpConfigInput {
    @Tool({ name, inputSchema: {} })
    class LongTool extends ToolContext {
      async execute() {
        return {};
      }
    }
    @App({ id: 'long', name: 'Long', tools: [LongTool] })
    class LongApp {}
    return { info: { name: 'tool-name-length', version: '1.0.0' }, apps: [LongApp], logging: { level: LogLevel.Off } };
  }

  it('serves a tool name of 128 characters', async () => {
    const server = await FrontMcpInstance.createDirect(serverWithToolNamed('t'.repeat(128)));
    const { tools } = await server.listTools();
    await server.dispose();

    expect(tools.map((tool) => tool.name)).toEqual(['t'.repeat(128)]);
  });

  it('stops startup for a tool name of 129 characters, naming the limit and the fix', async () => {
    await expect(FrontMcpInstance.createDirect(serverWithToolNamed('t'.repeat(129)))).rejects.toThrow(
      /is 129 characters long; MCP allows at most 128\. Shorten the tool's name, or give its App\.esm\(\) \/ App\.remote\(\) app a shorter `namespace`/,
    );
  });
});
