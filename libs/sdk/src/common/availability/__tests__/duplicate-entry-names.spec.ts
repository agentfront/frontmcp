/**
 * Two tools, or two prompts, of one app declared under the same name and both available fail startup with
 * `EntryValidationError` (BC2-015). Versions of an entry whose `availableWhen` keeps them apart are allowed.
 */
import 'reflect-metadata';

import { App, LogLevel, Prompt, PromptContext, Tool, ToolContext } from '../../../common';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { EntryValidationError } from '../../../errors';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';

@Tool({ name: 'echo', inputSchema: {} })
class FirstEchoTool extends ToolContext {
  async execute() {
    return { from: 'first' };
  }
}

@Tool({ name: 'echo', inputSchema: {} })
class SecondEchoTool extends ToolContext {
  async execute() {
    return { from: 'second' };
  }
}

@Tool({ name: 'export', inputSchema: {}, availableWhen: { runtime: ['node', 'bun', 'deno'] } })
class ExportToDiskTool extends ToolContext {
  async execute() {
    return { to: 'disk' };
  }
}

@Tool({ name: 'export', inputSchema: {}, availableWhen: { runtime: ['browser', 'edge'] } })
class ExportToStorageTool extends ToolContext {
  async execute() {
    return { to: 'storage' };
  }
}

@Tool({ name: 'report', inputSchema: {}, availableWhen: { surface: ['mcp'] } })
class McpReportTool extends ToolContext {
  async execute() {
    return { for: 'mcp' };
  }
}

@Tool({ name: 'report', inputSchema: {}, availableWhen: { surface: ['cli'] } })
class CliReportTool extends ToolContext {
  async execute() {
    return { for: 'cli' };
  }
}

@Tool({ name: 'audit', inputSchema: {}, availableWhen: { surface: ['mcp'] } })
class McpAuditTool extends ToolContext {
  async execute() {
    return { for: 'mcp' };
  }
}

@Tool({ name: 'audit', inputSchema: {}, availableWhen: { surface: ['agent'] } })
class FirstAgentAuditTool extends ToolContext {
  async execute() {
    return { for: 'agent' };
  }
}

@Tool({ name: 'audit', inputSchema: {}, availableWhen: { surface: ['agent'] } })
class SecondAgentAuditTool extends ToolContext {
  async execute() {
    return { for: 'agent' };
  }
}

@App({ id: 'audits', name: 'Audits', tools: [McpAuditTool, FirstAgentAuditTool, SecondAgentAuditTool] })
class AuditsApp {}

@Prompt({ name: 'summary', arguments: [] })
class FirstSummaryPrompt extends PromptContext {
  async execute() {
    return { messages: [] };
  }
}

@Prompt({ name: 'summary', arguments: [] })
class SecondSummaryPrompt extends PromptContext {
  async execute() {
    return { messages: [] };
  }
}

@App({
  id: 'desk',
  name: 'Desk',
  tools: [FirstEchoTool, SecondEchoTool, ExportToDiskTool, ExportToStorageTool, McpReportTool, CliReportTool],
})
class DeskApp {}

@App({ id: 'prompts', name: 'Prompts', prompts: [FirstSummaryPrompt, SecondSummaryPrompt] })
class PromptsApp {}

@App({ id: 'versions', name: 'Versions', tools: [ExportToDiskTool, ExportToStorageTool, McpReportTool, CliReportTool] })
class VersionsApp {}

function createServer(app: typeof DeskApp): Promise<DirectMcpServer> {
  return FrontMcpInstance.createDirect({
    info: { name: 'duplicate-entry-names', version: '1.0.0' },
    apps: [app],
    logging: { level: LogLevel.Off, enableConsole: false },
  });
}

describe('entries of one app declared under the same name', () => {
  it('fail startup by default, naming the tool and its app', async () => {
    const failure = createServer(DeskApp);

    await expect(failure).rejects.toBeInstanceOf(EntryValidationError);
    await expect(failure).rejects.toThrow('Tool "echo" is declared 2 times in app "desk"');
  });

  it('fail startup for two that overlap though the first of the name overlaps neither', async () => {
    await expect(createServer(AuditsApp)).rejects.toThrow('Tool "audit" is declared 2 times in app "audits"');
  });

  it('fail startup for two prompts too', async () => {
    await expect(createServer(PromptsApp)).rejects.toThrow('Prompt "summary" is declared 2 times in app "prompts"');
  });

  it('are allowed when availableWhen keeps them apart by runtime or surface', async () => {
    const server = await createServer(VersionsApp);
    try {
      expect((await server.callTool('export', {})).structuredContent).toEqual({ to: 'disk' });
    } finally {
      await server.dispose();
    }
  });
});
