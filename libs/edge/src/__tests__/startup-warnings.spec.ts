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

const sessionObjects = { idFromName: (name: string) => name, get: () => ({ fetch: async () => new Response() }) };

/** What an older client's `initialize`, and the readiness probe, are answered. */
async function start(
  config: Partial<EdgeMcpConfig> = {},
  env: Record<string, unknown> = {},
): Promise<{ status: number; body: unknown; initialized: number }> {
  const worker = createEdgeMcp({
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp],
    auth: { mode: 'public' },
    tasks: { enabled: false },
    logging: { enableConsole: false, transports: [WarningCapture] },
    ...config,
  } as EdgeMcpConfig);
  const answer = await worker.fetch(new Request('https://desk.example.com/readyz'), env);
  const params = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'older', version: '1.0.0' } };
  const initialize = new Request('https://desk.example.com/', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params }),
  });
  const { status: initialized } = await worker.fetch(initialize, env);
  return { status: answer.status, body: await answer.json(), initialized };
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
    'names a missing MCP_SESSION_SECRET where sessions are kept, and starts, with defaultProtocolVersion %s',
    async (defaultProtocolVersion) => {
      delete process.env['MCP_SESSION_SECRET'];
      const config = { sessions: {}, transport: { defaultProtocolVersion }, health: { includeDetails: true } };

      const { status, body, initialized } = await start(config, { FRONTMCP_SESSIONS: sessionObjects });

      expect(initialized).toBe(500);
      expect(warningsAbout('MCP_SESSION_SECRET is not set')).toHaveLength(1);
      expect(status).toBe(200);
      expect(body).toMatchObject({ probes: { 'session-secret': { status: 'degraded' } } });
    },
  );

  it.each([
    ['without `sessions`', {}],
    ['whose `sessions` have no binding', { sessions: {} }],
    ['without `sessions` that falls back to the older revisions', { transport: { defaultProtocolVersion: 'legacy' } }],
  ] as const)('says nothing of the secret for a Worker %s, which serves older clients', async (_label, config) => {
    delete process.env['MCP_SESSION_SECRET'];

    const { body, initialized } = await start({ ...config, health: { includeDetails: true } } as never);

    expect(initialized).toBe(200);
    expect(warningsAbout('MCP_SESSION_SECRET')).toEqual([]);
    expect(warningsAbout('no Durable Object bound')).toHaveLength('sessions' in config ? 1 : 0);
    expect(JSON.stringify(body)).not.toContain('session-secret');
  });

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

  it.each([
    ['FRONTMCP_SESSIONS', {}, { DESK_SESSIONS: sessionObjects }],
    ['DESK_SESSIONS', { binding: 'DESK_SESSIONS' }, { FRONTMCP_SESSIONS: sessionObjects }],
    ['FRONTMCP_SESSIONS', {}, { FRONTMCP_SESSIONS: 'no Durable Object' }],
  ])('names the binding %s that `sessions` misses, also in development', async (binding, sessions, env) => {
    process.env['NODE_ENV'] = 'development';

    await start({ sessions }, env);

    expect(warningsAbout('no Durable Object bound')).toEqual([expect.stringContaining(`bound as "${binding}"`)]);
  });

  it('says nothing of a binding that is there', async () => {
    await start({ sessions: {} }, { FRONTMCP_SESSIONS: sessionObjects });

    expect(warningsAbout('no Durable Object bound')).toEqual([]);
  });

  it('says nothing about memory that is acknowledged', async () => {
    await start({ storage: { memory: 'acknowledged' } });

    expect(warningsAbout('in memory')).toEqual([]);
  });

  it('says nothing of all this in development', async () => {
    process.env['NODE_ENV'] = 'development';
    delete process.env['MCP_SESSION_SECRET'];

    await start({ sessions: {} }, { FRONTMCP_SESSIONS: sessionObjects });

    expect([...warningsAbout('MCP_SESSION_SECRET'), ...warningsAbout('keeps this state')]).toEqual([]);
  });
});
