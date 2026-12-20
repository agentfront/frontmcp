/**
 * A dashboard turned on without its own auth outside development is named in a startup warning; by default it is off there.
 */
import 'reflect-metadata';

import { FrontMcpInstance, LogLevel } from '@frontmcp/sdk';

import { DashboardApp } from '../app/dashboard.app';
import { resetDashboardOptions } from '../dashboard.config-store';
import DashboardPlugin from '../dashboard.plugin';
import {
  dashboardPluginOptionsSchema,
  openDashboardWarning,
  type DashboardPluginOptionsInput,
} from '../dashboard.types';

const parse = (input: DashboardPluginOptionsInput = {}) => dashboardPluginOptionsSchema.parse(input);

describe('openDashboardWarning', () => {
  it('warns for a dashboard turned on outside development without auth', () => {
    expect(openDashboardWarning(parse({ enabled: true }), true)).toContain('is on without auth outside development');
  });

  it.each<[string, DashboardPluginOptionsInput, boolean]>([
    ['in development', { enabled: true }, false],
    ['with auth', { enabled: true, auth: { enabled: true, token: 'secret-token' } }, true],
    ['when it is off', { enabled: false }, true],
    ['outside development by default, where it is off', {}, true],
  ])('stays quiet %s', (_label, input, production) => {
    expect(openDashboardWarning(parse(input), production)).toBeUndefined();
  });
});

describe('DashboardApp startup', () => {
  const nodeEnv = process.env['NODE_ENV'];

  const sessionSecret = process.env['MCP_SESSION_SECRET'];

  beforeEach(() => {
    process.env['MCP_SESSION_SECRET'] = 'dashboard-startup-session-secret-0123456789abcdef';
  });

  afterEach(() => {
    process.env['NODE_ENV'] = nodeEnv;
    if (sessionSecret === undefined) delete process.env['MCP_SESSION_SECRET'];
    else process.env['MCP_SESSION_SECRET'] = sessionSecret;
    jest.restoreAllMocks();
  });

  async function warningsWhenStarted(options: DashboardPluginOptionsInput): Promise<string[]> {
    resetDashboardOptions();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await FrontMcpInstance.createHandler({
      info: { name: 'dashboard-startup', version: '1.0.0' },
      apps: [DashboardApp],
      auth: { mode: 'public' },
      plugins: [DashboardPlugin.init(options)],
      logging: { level: LogLevel.Off, enableConsole: false },
    });
    return warn.mock.calls.map(([message]) => String(message)).filter((m) => m.includes('[frontmcp:dashboard]'));
  }

  it('warns once at startup for a dashboard turned on when NODE_ENV is not set', async () => {
    delete process.env['NODE_ENV'];
    const warnings = await warningsWhenStarted({ enabled: true });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('The dashboard at /dashboard is on without auth');
  });

  it('stays quiet when NODE_ENV is not set and the dashboard keeps its default, off', async () => {
    delete process.env['NODE_ENV'];
    await expect(warningsWhenStarted({})).resolves.toEqual([]);
  });

  it('stays quiet with a dashboard token', async () => {
    delete process.env['NODE_ENV'];
    await expect(
      warningsWhenStarted({ enabled: true, auth: { enabled: true, token: 'secret-token' } }),
    ).resolves.toEqual([]);
  });
});
