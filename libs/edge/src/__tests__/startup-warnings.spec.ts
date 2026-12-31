/** What a production Worker says in its log about its own config when it starts, on its first request. */
import 'reflect-metadata';

import { App, LogTransport, LogTransportInterface, Tool, ToolContext, type LogRecord } from '@frontmcp/sdk';

import { createEdgeMcp, type EdgeMcpConfig } from '../index';

@Tool({ name: 'lookup', inputSchema: {} })
class LookupTool extends ToolContext {
  async execute() {
    return { ok: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [LookupTool] })
class DeskApp {}

const warnings: string[] = [];

@LogTransport({ name: 'WarningCapture', description: 'Keeps the warnings' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.levelName === 'warn') warnings.push(record.message);
  }
}

const ENV_KEYS = ['NODE_ENV', 'MCP_SESSION_SECRET'];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
const SECRET = 'startup-warnings-test-secret-0123456789abcdef';

async function start(config: Partial<EdgeMcpConfig> = {}): Promise<{ status: number; body: unknown }> {
  const worker = createEdgeMcp({
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp],
    auth: { mode: 'public' },
    tasks: { enabled: false },
    logging: { enableConsole: false, transports: [WarningCapture] },
    ...config,
  } as EdgeMcpConfig);
  const answer = await worker.fetch(new Request('https://desk.example.com/readyz'), {});
  return { status: answer.status, body: await answer.json() };
}

const warningsAbout = (text: string) => warnings.filter((warning) => warning.includes(text));

describe('the startup warnings of createEdgeMcp()', () => {
  beforeEach(() => {
    warnings.length = 0;
    process.env['NODE_ENV'] = 'production';
    process.env['MCP_SESSION_SECRET'] = SECRET;
  });

  afterAll(() => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it.each([undefined, 'legacy', '2026-07-28'] as const)(
    'names a missing MCP_SESSION_SECRET, and starts, with defaultProtocolVersion %s',
    async (defaultProtocolVersion) => {
      delete process.env['MCP_SESSION_SECRET'];

      const { status, body } = await start({
        transport: { defaultProtocolVersion },
        health: { includeDetails: true },
      });

      expect(warningsAbout('MCP_SESSION_SECRET is not set')).toHaveLength(1);
      expect(status).toBe(200);
      expect(JSON.stringify(body)).toContain('session-secret');
    },
  );

  it.each([undefined, 'warn', 'error'] as const)(
    'names what is kept in memory, and starts, with storage.memory %s',
    async (memory) => {
      const { status } = await start(memory && { storage: { memory } });

      const [warning, ...others] = warningsAbout('keeps this state in memory');
      expect(others).toEqual([]);
      expect(warning).toContain('rate-limit counts (set throttle.storage)');
      expect(warning).not.toContain('sessions (');
      expect(status).toBe(200);
    },
  );

  it('names an http.userContent it does not serve', async () => {
    await start({ http: { userContent: { port: 0, root: '/srv/files' } } } as never);

    expect(warningsAbout('http.userContent is ignored: a Worker (createEdgeMcp)')).toHaveLength(1);
  });

  it('says nothing about memory that is acknowledged', async () => {
    await start({ storage: { memory: 'acknowledged' } });

    expect(warningsAbout('in memory')).toEqual([]);
  });

  it('says nothing of all this in development', async () => {
    process.env['NODE_ENV'] = 'development';
    delete process.env['MCP_SESSION_SECRET'];

    await start();

    expect([...warningsAbout('MCP_SESSION_SECRET'), ...warningsAbout('keeps this state')]).toEqual([]);
  });
});
