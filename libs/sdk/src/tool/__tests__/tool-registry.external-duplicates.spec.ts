/**
 * A tool loaded by `Tool.esm()` under the name of a tool its app already has, both available, fails startup with
 * `EntryValidationError` as two local tools do (BC2-015).
 */
import 'reflect-metadata';

import { App, LogLevel, Tool, ToolContext, type ToolRecord } from '../../common';
import { EntryValidationError } from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { normalizeTool } from '../tool.utils';

const loadedTools: Array<() => ToolRecord> = [];

jest.mock('../tool-external.loader', () => ({
  loadExternalToolRecords: jest.fn(async () => loadedTools.map((load) => load())),
}));

@Tool({ name: 'echo', inputSchema: {} })
class LocalEchoTool extends ToolContext {
  async execute() {
    return { from: 'local' };
  }
}

@Tool({ name: 'echo', inputSchema: {} })
class LoadedEchoTool extends ToolContext {
  async execute() {
    return { from: 'loaded' };
  }
}

@Tool({ name: 'shout', inputSchema: {} })
class LoadedShoutTool extends ToolContext {
  async execute() {
    return { from: 'loaded' };
  }
}

@Tool({ name: 'echo', inputSchema: {}, availableWhen: { runtime: ['browser'] } })
class LoadedBrowserEchoTool extends ToolContext {
  async execute() {
    return { from: 'browser' };
  }
}

function startWith(loaded: Array<new (...args: never[]) => ToolContext>) {
  loadedTools.splice(0, loadedTools.length, ...loaded.map((cls) => () => normalizeTool(cls)));
  @App({ id: 'desk', name: 'Desk', tools: [LocalEchoTool, Tool.esm('@acme/tools@^1.0.0', 'echo')] })
  class DeskApp {}
  return FrontMcpInstance.createDirect({
    info: { name: 'external-duplicates', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
  });
}

describe('a loaded tool beside a local tool of the same name', () => {
  it('fails startup when both are available', async () => {
    await expect(startWith([LoadedEchoTool])).rejects.toThrow(EntryValidationError);
    await expect(startWith([LoadedEchoTool])).rejects.toThrow(/Tool "echo" is declared 2 times/);
  });

  it('starts with a loaded tool of another name, or one availableWhen keeps apart', async () => {
    for (const loaded of [[LoadedShoutTool], [LoadedBrowserEchoTool]]) {
      const server = await startWith(loaded);
      const names = (await server.listTools()).tools.map((tool) => tool.name);
      expect(names).toContain('echo');
      await server.dispose();
    }
  });
});
