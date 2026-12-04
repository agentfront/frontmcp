/**
 * An `availableWhen` value FrontMCP never reports, such as `runtime: ["nodejs"]`, never matches. By default the entry
 * is never available, as in 1.x, and a warning names it once. Under `future.strictAvailableWhen` startup fails.
 */
import 'reflect-metadata';

import { App, LogLevel, LogTransport, LogTransportInterface, Tool, ToolContext, type LogRecord } from '../../../common';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { EntryValidationError } from '../../../errors';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import { unknownAvailabilityValues } from '../availability.utils';

const warnings: string[] = [];

@LogTransport({ name: 'AvailabilityValueWarnings', description: 'Keeps warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn) warnings.push(record.message);
  }
}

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

function createServer(future?: { strictAvailableWhen: boolean }): Promise<DirectMcpServer> {
  return FrontMcpInstance.createDirect({
    info: { name: 'availability-unknown-values', version: '1.0.0' },
    apps: [DeskApp],
    ...(future ? { future } : {}),
    logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
  });
}

const valueWarnings = () => warnings.filter((message) => message.includes('strictAvailableWhen'));

describe('availableWhen values FrontMCP never reports', () => {
  beforeEach(() => {
    warnings.length = 0;
  });

  it('are named per axis; env is any NODE_ENV', () => {
    expect(
      unknownAvailabilityValues({ runtime: ['nodejs', 'node'], os: ['macos'], target: ['cli'], env: ['qa'] }),
    ).toEqual(['os: "macos"', 'runtime: "nodejs"']);
  });

  it('leave the entry unavailable by default, with one warning that names it', async () => {
    const server = await createServer();
    try {
      const names = (await server.listTools()).tools.map((tool) => tool.name);

      expect(names).not.toContain('export_to_disk');
      expect(valueWarnings()).toHaveLength(1);
      expect(valueWarnings()[0]).toContain('"export_to_disk"');
      expect(valueWarnings()[0]).toContain('runtime: "nodejs"');
    } finally {
      await server.dispose();
    }
  });

  it('fail startup under future.strictAvailableWhen', async () => {
    await expect(createServer({ strictAvailableWhen: true })).rejects.toBeInstanceOf(EntryValidationError);
    expect(valueWarnings()).toEqual([]);
  });
});
