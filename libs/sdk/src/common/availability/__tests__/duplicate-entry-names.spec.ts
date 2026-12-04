/**
 * Two tools, or two prompts, of one app declared under the same name and both available. By default only the first
 * is listed and called, as in 1.x, and a warning names them once. Under `future.uniqueEntryNames` startup fails.
 * Versions of an entry whose `availableWhen` keeps them apart are allowed either way.
 */
import 'reflect-metadata';

import {
  App,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Prompt,
  PromptContext,
  Tool,
  ToolContext,
  type LogRecord,
} from '../../../common';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { EntryValidationError } from '../../../errors';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';

const warnings: string[] = [];

@LogTransport({ name: 'DuplicateNameWarnings', description: 'Keeps warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn) warnings.push(record.message);
  }
}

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
  prompts: [FirstSummaryPrompt, SecondSummaryPrompt],
})
class DeskApp {}

@App({ id: 'versions', name: 'Versions', tools: [ExportToDiskTool, ExportToStorageTool, McpReportTool, CliReportTool] })
class VersionsApp {}

function createServer(app: typeof DeskApp, future?: { uniqueEntryNames: boolean }): Promise<DirectMcpServer> {
  return FrontMcpInstance.createDirect({
    info: { name: 'duplicate-entry-names', version: '1.0.0' },
    apps: [app],
    ...(future ? { future } : {}),
    logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
  });
}

const duplicateWarnings = () => warnings.filter((message) => message.includes('uniqueEntryNames'));

describe('entries of one app declared under the same name', () => {
  beforeEach(() => {
    warnings.length = 0;
  });

  it('list and call the first by default, with one warning for each name', async () => {
    const server = await createServer(DeskApp);
    try {
      const echoes = (await server.listTools()).tools.filter((tool) => tool.name === 'echo');

      expect(echoes).toHaveLength(1);
      expect((await server.callTool('echo', {})).structuredContent).toEqual({ from: 'first' });
      expect(duplicateWarnings()).toEqual([
        expect.stringContaining('Tool "echo" is declared 2 times in app "desk"'),
        expect.stringContaining('Prompt "summary" is declared 2 times in app "desk"'),
      ]);
    } finally {
      await server.dispose();
    }
  });

  it('fail startup under future.uniqueEntryNames', async () => {
    await expect(createServer(DeskApp, { uniqueEntryNames: true })).rejects.toBeInstanceOf(EntryValidationError);
  });

  it('are allowed when availableWhen keeps them apart by runtime or surface', async () => {
    const server = await createServer(VersionsApp, { uniqueEntryNames: true });
    try {
      expect((await server.callTool('export', {})).structuredContent).toEqual({ to: 'disk' });
      expect(duplicateWarnings()).toEqual([]);
    } finally {
      await server.dispose();
    }
  });
});
