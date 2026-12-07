import 'reflect-metadata';

import { inspect } from 'node:util';

import { App, LogLevel, LogTransport, LogTransportInterface, Tool, ToolContext, type LogRecord } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type DirectMcpServer } from '../direct.types';

const THROWN_MESSAGE = 'inventory service timed out for sku 42';
const reservationFailure = new Error('warehouse refused the reservation for sku 42');

const capturedLogLines: string[] = [];

@LogTransport({ name: 'DirectErrorCaptureLogger', description: 'Captures every log record for assertions' })
class CaptureLogTransport extends LogTransportInterface {
  log(record: LogRecord): void {
    const formatArgument = (value: unknown) => (typeof value === 'string' ? value : inspect(value, { depth: 6 }));
    capturedLogLines.push([record.message, ...record.args].map(formatArgument).join(' '));
  }
}

@Tool({ name: 'check_stock', inputSchema: {} })
class CheckStockTool extends ToolContext {
  async execute(): Promise<{ inStock: boolean }> {
    throw new Error(THROWN_MESSAGE);
  }
}

@Tool({ name: 'reserve_stock', inputSchema: {} })
class ReserveStockTool extends ToolContext {
  async execute(): Promise<{ reserved: boolean }> {
    this.fail(reservationFailure);
  }
}

@App({ id: 'shop', name: 'Shop', tools: [CheckStockTool, ReserveStockTool] })
class ShopApp {}

describe('DirectMcpServer failure logging', () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'direct-error-logging', version: '1.0.0' },
      apps: [ShopApp],
      logging: { level: LogLevel.Info, enableConsole: false, transports: [CaptureLogTransport] },
    });
  });

  afterAll(async () => {
    await server.dispose();
  });

  it('answers a failed direct tool call with an isError result and logs it once (#1705)', async () => {
    capturedLogLines.length = 0;

    const result = await server.callTool('check_stock', {});

    expect(result).toMatchObject({ isError: true, _meta: { code: 'TOOL_EXECUTION_ERROR' } });
    const failureLines = capturedLogLines.filter((line) => line.includes(THROWN_MESSAGE));
    expect(failureLines).toHaveLength(1);
    expect(failureLines[0]).toContain("toolName: 'check_stock'");
  });

  it('answers the plain Error passed to this.fail() as TOOL_EXECUTION_ERROR, as when it is thrown, and logs it once', async () => {
    capturedLogLines.length = 0;

    const result = await server.callTool('reserve_stock', {});

    expect(result).toMatchObject({ isError: true, _meta: { code: 'TOOL_EXECUTION_ERROR' } });
    const failureLines = capturedLogLines.filter((line) => line.includes(reservationFailure.message));
    expect(failureLines).toHaveLength(1);
    expect(failureLines[0]).toContain("toolName: 'reserve_stock'");
  });
});
