/**
 * An `availableWhen` value FrontMCP never reports, such as `runtime: ["nodejs"]`, would never match: startup fails
 * with `EntryValidationError`, naming the entry and its values (BC2-014).
 */
import 'reflect-metadata';

import { App, LogLevel, Tool, ToolContext } from '../../../common';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { EntryValidationError } from '../../../errors';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import { unknownAvailabilityValues } from '../availability.utils';

@Tool({ name: 'export_to_disk', inputSchema: {}, availableWhen: { runtime: ['nodejs'] } })
class ExportToDiskTool extends ToolContext {
  async execute() {
    return { location: '/var/exports/tickets.csv' };
  }
}

@Tool({ name: 'export_anywhere', inputSchema: {}, availableWhen: { runtime: ['node', 'browser'], env: ['qa'] } })
class ExportAnywhereTool extends ToolContext {
  async execute() {
    return { location: 'tickets.csv' };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [ExportToDiskTool, ExportAnywhereTool] })
class DeskApp {}

@App({ id: 'known', name: 'Known', tools: [ExportAnywhereTool] })
class KnownValuesApp {}

function createServer(app: typeof DeskApp): Promise<DirectMcpServer> {
  return FrontMcpInstance.createDirect({
    info: { name: 'availability-unknown-values', version: '1.0.0' },
    apps: [app],
    logging: { level: LogLevel.Off, enableConsole: false },
  });
}

describe('availableWhen values FrontMCP never reports', () => {
  it('are named per axis; env is any NODE_ENV', () => {
    expect(
      unknownAvailabilityValues({ runtime: ['nodejs', 'node'], os: ['macos'], target: ['cli'], env: ['qa'] }),
    ).toEqual(['os: "macos"', 'runtime: "nodejs"']);
  });

  it('fail startup by default, naming the entry and its values', async () => {
    const failure = createServer(DeskApp);

    await expect(failure).rejects.toBeInstanceOf(EntryValidationError);
    await expect(failure).rejects.toThrow('"export_to_disk" (runtime: "nodejs")');
  });

  it('leave an entry whose values are all known to start', async () => {
    const server = await createServer(KnownValuesApp);
    await server.dispose();
  });
});
