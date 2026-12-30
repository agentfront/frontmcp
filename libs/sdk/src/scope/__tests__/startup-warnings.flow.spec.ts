/** What a production server warns of at startup: nothing it was told to accept, and no default it did not choose. */
import 'reflect-metadata';

import { resetRuntimeContext } from '@frontmcp/utils';

import {
  App,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
  type LogRecord,
} from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

@Tool({ name: 'ping', inputSchema: {}, rateLimit: { maxRequests: 5, windowMs: 1_000 } })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

const records: { level: LogLevel; message: string }[] = [];

@LogTransport({ name: 'Records', description: 'Keeps what the server logs' })
class RecordingTransport extends LogTransportInterface {
  log({ level, message }: LogRecord) {
    records.push({ level, message });
  }
}

const savedEnv = { ...process.env };
let consoleWarn: jest.SpiedFunction<typeof console.warn>;

beforeEach(() => {
  process.env['NODE_ENV'] = 'production';
  process.env['MCP_SESSION_SECRET'] = 'startup-warnings-spec-0123456789abcdef';
  records.length = 0;
  consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  process.env = { ...savedEnv };
  resetRuntimeContext();
  consoleWarn.mockRestore();
});

async function warningsOf(extra: Partial<FrontMcpConfigInput> = {}): Promise<string[]> {
  const listener = await FrontMcpInstance.createRequestListener({
    info: { name: 'startup-warnings', version: '1.0.0' },
    apps: [DeskApp],
    auth: { mode: 'public' },
    logging: { level: LogLevel.Info, enableConsole: false, transports: [RecordingTransport] },
    ...extra,
  } as FrontMcpConfigInput);
  await listener.close();
  const logged = records.filter(({ level }) => level === LogLevel.Warn).map(({ message }) => message);
  return [...logged, ...consoleWarn.mock.calls.map(([message]) => String(message))];
}

const MEMORY = /in-memory storage|state in memory/;
const PROTOCOL = /SSE transport is not supported in serverless deployments/;

describe('a production server on memory', () => {
  it('says so, and names the storage of its rate limits', async () => {
    const warnings = await warningsOf();

    expect(warnings.some((warning) => warning.includes('GuardManager: No storage config provided'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('This production server keeps this state in memory'))).toBe(
      true,
    );
  });

  it("says nothing about memory with storage: { memory: 'acknowledged' }", async () => {
    const warnings = await warningsOf({ storage: { memory: 'acknowledged' } });

    expect(warnings.filter((warning) => MEMORY.test(warning))).toEqual([]);
  });
});

describe('a serverless server', () => {
  beforeEach(() => {
    process.env['FRONTMCP_DEPLOYMENT_MODE'] = 'serverless';
    resetRuntimeContext();
  });

  it('does not warn of the default protocol, and still logs what it cannot serve', async () => {
    const warnings = await warningsOf();

    expect(warnings.filter((warning) => PROTOCOL.test(warning))).toEqual([]);
    expect(records).toContainEqual({ level: LogLevel.Info, message: expect.stringMatching(PROTOCOL) });
  });

  it.each(['modern', 'full'] as const)('warns of the protocol %s, which was chosen', async (protocol) => {
    const warnings = await warningsOf({ transport: { protocol } });

    expect(warnings.filter((warning) => PROTOCOL.test(warning))).toHaveLength(1);
  });
});
