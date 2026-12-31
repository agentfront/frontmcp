/**
 * In production, a server that serves MCP over HTTP encrypts the session ids of clients before MCP 2026-07-28 with
 * MCP_SESSION_SECRET. Without the secret, a server that falls back to the session pipeline refuses to start; one that
 * falls back to MCP 2026-07-28 starts, and `/readyz` reports the missing secret. A server that keeps no sessions
 * needs none: a fetch handler without a session host, and a Node server on 'stateless-api'.
 */
import 'reflect-metadata';

import { resetRuntimeContext } from '@frontmcp/utils';

import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { FrontMcpServerInstance } from '../../server/server.instance';
import { loadStreamableHttpTransport } from '../../transport/adapters/transport.streamable-http.adapter';
import { FrontMcpInstance } from '../front-mcp';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

/** A session host, as a Worker with `sessions` has: its session ids are encrypted. */
const sessionHost = { sessionRouter: async () => undefined };

function serverConfig(extra: Partial<FrontMcpConfigInput> = {}): FrontMcpConfigInput {
  return {
    info: { name: 'session-secret', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off, enableConsole: false },
    auth: { mode: 'public' },
    ...extra,
  };
}

const REFUSED = {
  code: 'SESSION_SECRET_REQUIRED',
  message: expect.stringContaining('set MCP_SESSION_SECRET'),
};

describe('MCP_SESSION_SECRET at startup', () => {
  const saved = {
    nodeEnv: process.env['NODE_ENV'],
    secret: process.env['MCP_SESSION_SECRET'],
    deployment: process.env['FRONTMCP_DEPLOYMENT_MODE'],
  };

  // A started server loads it in the background, which must not outlive the tests
  afterAll(() => loadStreamableHttpTransport());

  beforeEach(() => {
    process.env['NODE_ENV'] = 'production';
    delete process.env['MCP_SESSION_SECRET'];
    jest.spyOn(FrontMcpServerInstance.prototype, 'start').mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const [key, value] of [
      ['NODE_ENV', saved.nodeEnv],
      ['MCP_SESSION_SECRET', saved.secret],
      ['FRONTMCP_DEPLOYMENT_MODE', saved.deployment],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetRuntimeContext();
  });

  describe('a server that falls back to the session pipeline', () => {
    it.each([
      ['bootstrap()', () => FrontMcpInstance.bootstrap(serverConfig())],
      ['createHandler()', () => FrontMcpInstance.createHandler(serverConfig())],
      [
        'runUnixSocket()',
        () => FrontMcpInstance.runUnixSocket({ ...serverConfig(), socketPath: '/tmp/frontmcp-secret-test.sock' }),
      ],
      [
        'createFetchHandler() with a session host and defaultProtocolVersion legacy',
        () =>
          FrontMcpInstance.createFetchHandler(
            serverConfig({ transport: { defaultProtocolVersion: 'legacy' } }),
            sessionHost,
          ),
      ],
    ])('%s refuses to start without it', async (_label, start) => {
      await expect(start()).rejects.toMatchObject(REFUSED);
    });

    it('starts with it', async () => {
      process.env['MCP_SESSION_SECRET'] = 'session-secret-startup-spec-0123456789abcdef';
      await expect(FrontMcpInstance.createHandler(serverConfig())).resolves.toBeDefined();
    });

    it('starts without it outside production', async () => {
      process.env['NODE_ENV'] = 'test';
      await expect(FrontMcpInstance.createHandler(serverConfig())).resolves.toBeDefined();
    });

    it('refuses to start without it in a distributed deployment outside production too', async () => {
      process.env['NODE_ENV'] = 'test';
      process.env['FRONTMCP_DEPLOYMENT_MODE'] = 'distributed';
      resetRuntimeContext();
      await expect(FrontMcpInstance.createHandler(serverConfig())).rejects.toMatchObject(REFUSED);
    });
  });

  describe('a server that falls back to MCP 2026-07-28', () => {
    it('starts, and /readyz stays ready with a degraded session-secret check', async () => {
      const handler = await FrontMcpInstance.createFetchHandler(
        serverConfig({ health: { includeDetails: true } }),
        sessionHost,
      );

      const response = await handler(new Request('https://desk.example.com/readyz'));
      const body = (await response.json()) as { status: string; probes?: Record<string, { status: string }> };

      expect(response.status).toBe(200);
      expect(body.status).toBe('ready');
      expect(body.probes?.['session-secret']).toMatchObject({
        status: 'degraded',
        error: expect.stringContaining('MCP_SESSION_SECRET'),
      });
    });

    it('has no session-secret check while its session host is not there', async () => {
      const handler = await FrontMcpInstance.createFetchHandler(serverConfig({ health: { includeDetails: true } }), {
        ...sessionHost,
        keepsSessions: false,
      });

      const body = (await (await handler(new Request('https://desk.example.com/readyz'))).json()) as {
        probes?: Record<string, unknown>;
      };

      expect(body.probes?.['session-secret']).toBeUndefined();
    });

    it('starts through createHandler() when the config sets the fallback', async () => {
      await expect(
        FrontMcpInstance.createHandler(serverConfig({ transport: { defaultProtocolVersion: '2026-07-28' } })),
      ).resolves.toBeDefined();
    });

    it('has no session-secret check when the secret is set', async () => {
      process.env['MCP_SESSION_SECRET'] = 'session-secret-startup-spec-0123456789abcdef';
      const handler = await FrontMcpInstance.createFetchHandler(
        serverConfig({ health: { includeDetails: true } }),
        sessionHost,
      );

      const body = (await (await handler(new Request('https://desk.example.com/readyz'))).json()) as {
        probes?: Record<string, unknown>;
      };

      expect(body.probes?.['session-secret']).toBeUndefined();
    });
  });

  describe('a server that keeps no sessions', () => {
    const statelessApi = serverConfig({ transport: { protocol: 'stateless-api' } });

    it.each([
      ['bootstrap()', () => FrontMcpInstance.bootstrap(statelessApi)],
      ['createHandler()', () => FrontMcpInstance.createHandler(statelessApi)],
      [
        'runUnixSocket()',
        () => FrontMcpInstance.runUnixSocket({ ...statelessApi, socketPath: '/tmp/frontmcp-no-secret-test.sock' }),
      ],
    ])("%s starts on 'stateless-api' without it", async (_label, start) => {
      await expect(start()).resolves.toBeDefined();
    });

    it.each([
      ['by default', undefined],
      ['with defaultProtocolVersion legacy', { defaultProtocolVersion: 'legacy' as const }],
    ])('a fetch handler starts without it %s, with nothing to report on /readyz', async (_label, transport) => {
      const handler = await FrontMcpInstance.createFetchHandler(
        serverConfig({ health: { includeDetails: true }, transport }),
      );

      const body = (await (await handler(new Request('https://desk.example.com/readyz'))).json()) as {
        status: string;
        probes?: Record<string, unknown>;
      };

      expect(body.status).toBe('ready');
      expect(body.probes?.['session-secret']).toBeUndefined();
    });

    it.each([
      ['streamable HTTP too', { stateless: true, streamable: true, sse: false, legacy: false, json: false }],
      ['the SSE listener too', { stateless: true, streamable: false, sse: true, legacy: false, json: false }],
      ['legacy SSE too', { stateless: true, streamable: false, sse: false, legacy: true, json: false }],
      ['stateful JSON too', { stateless: true, streamable: false, sse: false, legacy: false, json: true }],
    ])('a Node server that serves %s still refuses to start', async (_label, protocol) => {
      await expect(FrontMcpInstance.createHandler(serverConfig({ transport: { protocol } }))).rejects.toMatchObject(
        REFUSED,
      );
    });
  });

  it('is not needed by a server that does not serve HTTP', async () => {
    const server = await FrontMcpInstance.createDirect(serverConfig());
    await server.dispose();
  });
});
