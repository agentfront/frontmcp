/**
 * A production server that serves HTTP must set `auth` (#1633, BC2-026). Without it 1.x served in public mode, open
 * to anyone. Written explicitly, `auth: { mode: 'public' }` keeps working; development, tests and the in-process
 * entries are unchanged.
 */
import 'reflect-metadata';

import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { AuthModeRequiredError } from '../../errors';
import { FrontMcpServerInstance } from '../../server/server.instance';
import { assertExplicitAuth } from '../explicit-auth.check';
import { FrontMcpInstance } from '../front-mcp';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

@App({ id: 'billing', name: 'Billing', tools: [PingTool], auth: { mode: 'public' } })
class BillingApp {}

function serverConfig(extra: Partial<FrontMcpConfigInput> = {}): FrontMcpConfigInput {
  return {
    info: { name: 'explicit-auth', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off, enableConsole: false },
    ...extra,
  } as FrontMcpConfigInput;
}

const REFUSED = { code: 'AUTH_MODE_REQUIRED', message: expect.stringContaining("{ mode: 'public' }") };

describe('auth at startup in production', () => {
  const saved = { nodeEnv: process.env['NODE_ENV'], secret: process.env['MCP_SESSION_SECRET'] };

  beforeEach(() => {
    process.env['NODE_ENV'] = 'production';
    process.env['MCP_SESSION_SECRET'] = 'explicit-auth-startup-spec-0123456789abcdef';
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

  it.each([
    ['bootstrap()', () => FrontMcpInstance.bootstrap(serverConfig())],
    ['createHandler()', () => FrontMcpInstance.createHandler(serverConfig())],
    ['createRequestListener()', () => FrontMcpInstance.createRequestListener(serverConfig())],
    ['createFetchHandler()', () => FrontMcpInstance.createFetchHandler(serverConfig())],
  ])('%s refuses a server with no auth, naming the setting', async (_label, start) => {
    await expect(start()).rejects.toMatchObject(REFUSED);
  });

  it('starts a server that writes auth: { mode: public }', async () => {
    const listener = await FrontMcpInstance.createRequestListener(serverConfig({ auth: { mode: 'public' } }));
    await listener.close();
  });

  it('starts a server with no auth outside production', async () => {
    process.env['NODE_ENV'] = 'test';
    const listener = await FrontMcpInstance.createRequestListener(serverConfig());
    await listener.close();
  });

  it('serves a server with no auth in process (createDirect)', async () => {
    const server = await FrontMcpInstance.createDirect(serverConfig());
    await server.dispose();
  });

  it('bootstrap() with serve: false is not checked', async () => {
    const instance = await FrontMcpInstance.bootstrap(serverConfig({ serve: false }));
    await instance?.shutdown();
  });

  it('does not check a server in a browser page', () => {
    expect(() => assertExplicitAuth({}, 'browser')).not.toThrow();
  });

  describe('a splitByApp server', () => {
    it('is covered when every app sets auth', () => {
      expect(() => assertExplicitAuth({ splitByApp: true, apps: [BillingApp] })).not.toThrow();
    });

    it('names the apps that set none', () => {
      expect(() => assertExplicitAuth({ splitByApp: true, apps: [BillingApp, DeskApp] })).toThrow(
        new AuthModeRequiredError(['desk']),
      );
    });

    it('names a lazy app, whose scope has no auth of its own: the @App it imports cannot declare one', () => {
      const lazyBilling = { name: 'Billing', lazy: async () => BillingApp };

      expect(() => assertExplicitAuth({ splitByApp: true, apps: [lazyBilling] })).toThrow(
        new AuthModeRequiredError(['Billing']),
      );
    });
  });
});
