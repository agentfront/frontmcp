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

describe('names a client could not tell apart', () => {
  function toolNamed(name: string, result: string) {
    @Tool({ name, inputSchema: {} })
    class NamedTool extends ToolContext {
      async execute() {
        return { result };
      }
    }
    return NamedTool;
  }

  function server(apps: FrontMcpConfigInput['apps']): FrontMcpConfigInput {
    return { info: { name: 'name-collisions', version: '1.0.0' }, apps, logging: { level: LogLevel.Off } };
  }

  it("stops startup for a tool named like another app's qualified name", async () => {
    @App({ id: 'billing', name: 'Billing', tools: [toolNamed('refund', 'billing')] })
    class BillingApp {}
    @App({ id: 'payments', name: 'Payments', tools: [toolNamed('refund', 'payments')] })
    class PaymentsApp {}
    @App({ id: 'legacy', name: 'Legacy', tools: [toolNamed('billing.refund', 'legacy')] })
    class LegacyApp {}

    await expect(FrontMcpInstance.createDirect(server([BillingApp, PaymentsApp, LegacyApp]))).rejects.toThrow(
      /Tool name collision: the name of tool "billing\.refund" of "legacy" is the full name of tool "refund" of "billing"/,
    );
  });

  it('stops startup for a 128-character name two apps share, which tools/list would qualify past 128', async () => {
    const name = 'r'.repeat(128);
    @App({ id: 'a', name: 'A', tools: [toolNamed(name, 'a')] })
    class AApp {}
    @App({ id: 'b', name: 'B', tools: [toolNamed(name, 'b')] })
    class BApp {}

    await expect(FrontMcpInstance.createDirect(server([AApp, BApp]))).rejects.toThrow(
      /is listed as "a\.r+…", 130 characters long; MCP allows at most 128/,
    );
  });

  it("stops startup for a prompt named like another app's qualified prompt name", async () => {
    @Prompt({ name: 'crm.summary', arguments: [] })
    class LegacySummaryPrompt extends PromptContext {
      async execute() {
        return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text: 'legacy' } }] };
      }
    }
    @App({ id: 'legacy', name: 'Legacy', prompts: [LegacySummaryPrompt] })
    class LegacyApp {}

    await expect(FrontMcpInstance.createDirect(server([CrmApp, ErpApp, LegacyApp]))).rejects.toThrow(
      /the name of prompt "crm\.summary" of "legacy" is the full name of prompt "summary" of "crm"/,
    );
  });
});
