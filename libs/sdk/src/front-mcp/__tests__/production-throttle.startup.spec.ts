/**
 * A production server that serves HTTP gets a server-wide rate and concurrency limit per caller unless `throttle`
 * sets its own or `throttle.enabled` is `false` (#1633, BC2-027). Development, tests and in-process entries keep
 * what they configure.
 */
import 'reflect-metadata';

import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import type { Scope } from '../../scope/scope.instance';
import { FrontMcpServerInstance } from '../../server/server.instance';
import { FrontMcpInstance } from '../front-mcp';
import { applyProductionThrottle, PRODUCTION_THROTTLE_DEFAULTS } from '../production-throttle';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

function serverConfig(extra: Partial<FrontMcpConfigInput> = {}): FrontMcpConfigInput {
  return {
    info: { name: 'production-throttle', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off, enableConsole: false },
    auth: { mode: 'public' },
    ...extra,
  } as FrontMcpConfigInput;
}

type SocketOptions = Parameters<typeof FrontMcpInstance.runUnixSocket>[0];
interface StartsServer {
  startOrRelease(): Promise<void>;
}

async function guardConfigOf(config: FrontMcpConfigInput) {
  const instance = await FrontMcpInstance.bootstrap(config);
  try {
    return (instance?.getPrimaryScope() as Scope | undefined)?.rateLimitManager?.config;
  } finally {
    await instance?.shutdown();
  }
}

describe('the production throttle', () => {
  const saved = { nodeEnv: process.env['NODE_ENV'], secret: process.env['MCP_SESSION_SECRET'] };

  beforeEach(() => {
    process.env['NODE_ENV'] = 'production';
    process.env['MCP_SESSION_SECRET'] = 'production-throttle-spec-0123456789abcdef';
    jest.spyOn(FrontMcpServerInstance.prototype, 'start').mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const [key, value] of [
      ['NODE_ENV', saved.nodeEnv],
      ['MCP_SESSION_SECRET', saved.secret],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('limits a server with no throttle to 600 requests a minute and 20 calls at once per caller', async () => {
    expect(await guardConfigOf(serverConfig())).toMatchObject({
      enabled: true,
      global: { maxRequests: 600, windowMs: 60_000, partitionBy: 'caller' },
      globalConcurrency: { maxConcurrent: 20, queueTimeoutMs: 0, partitionBy: 'caller' },
    });
  });

  it('keeps the limits a throttle sets, and adds the server-wide ones it leaves out', async () => {
    const config = await guardConfigOf(
      serverConfig({
        throttle: { enabled: true, global: { maxRequests: 5_000, windowMs: 60_000, partitionBy: 'ip' } },
      }),
    );

    expect(config?.global).toMatchObject({ maxRequests: 5_000, partitionBy: 'ip' });
    expect(config?.globalConcurrency).toEqual(PRODUCTION_THROTTLE_DEFAULTS.globalConcurrency);
  });

  it('turns every limit off with throttle: { enabled: false }', async () => {
    expect(await guardConfigOf(serverConfig({ throttle: { enabled: false } }))).toBeUndefined();
  });

  it('adds nothing outside production', async () => {
    process.env['NODE_ENV'] = 'test';
    expect(await guardConfigOf(serverConfig())).toBeUndefined();
  });

  it('limits a server on a Unix socket, without auth too', async () => {
    const { auth: _auth, ...config } = serverConfig() as FrontMcpConfigInput & { auth?: unknown };
    const started: FrontMcpInstance[] = [];
    const startOrRelease = jest.spyOn(FrontMcpInstance.prototype as unknown as StartsServer, 'startOrRelease');
    startOrRelease.mockImplementation(async function (this: FrontMcpInstance) {
      started.push(this);
    });
    const handle = await FrontMcpInstance.runUnixSocket({ ...config, socketPath: '/unused.sock' } as SocketOptions);
    try {
      expect((started[0].getPrimaryScope() as Scope).rateLimitManager?.config).toMatchObject({
        global: PRODUCTION_THROTTLE_DEFAULTS.global,
        globalConcurrency: PRODUCTION_THROTTLE_DEFAULTS.globalConcurrency,
      });
    } finally {
      await handle.close();
    }
  });

  it('applyProductionThrottle() leaves a config with enabled: false as written', () => {
    const config = { throttle: { enabled: false } };
    applyProductionThrottle(config);

    expect(config.throttle).toEqual({ enabled: false });
  });

  it('applyProductionThrottle() adds nothing to a server in a browser page', () => {
    const config = {};
    applyProductionThrottle(config, 'browser');

    expect(config).toEqual({});
  });
});
