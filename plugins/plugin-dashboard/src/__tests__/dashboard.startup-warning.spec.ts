/**
 * A dashboard that is on without its own auth outside development and test is named in a startup warning.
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
  it.each([
    ['NODE_ENV unset', undefined],
    ['NODE_ENV staging', 'staging'],
  ])('warns for the default dashboard with %s', (_label, nodeEnv) => {
    expect(openDashboardWarning(parse(), nodeEnv)).toContain('is on without auth');
  });

  it('warns for a dashboard turned on in production without auth', () => {
    expect(openDashboardWarning(parse({ enabled: true }), 'production')).toContain('NODE_ENV is "production"');
  });

  it.each<[string, DashboardPluginOptionsInput, string | undefined]>([
    ['in development', {}, 'development'],
    ['in test', {}, 'test'],
    ['with auth', { auth: { enabled: true, token: 'secret-token' } }, undefined],
    ['when it is off', { enabled: false }, undefined],
    ['in production by default', {}, 'production'],
  ])('stays quiet %s', (_label, input, nodeEnv) => {
    expect(openDashboardWarning(parse(input), nodeEnv)).toBeUndefined();
  });
});

describe('DashboardApp startup', () => {
  const nodeEnv = process.env['NODE_ENV'];

  afterEach(() => {
    process.env['NODE_ENV'] = nodeEnv;
    jest.restoreAllMocks();
  });

  async function warningsWhenStarted(options: DashboardPluginOptionsInput): Promise<string[]> {
    resetDashboardOptions();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await FrontMcpInstance.createHandler({
      info: { name: 'dashboard-startup', version: '1.0.0' },
      apps: [DashboardApp],
      plugins: [DashboardPlugin.init(options)],
      logging: { level: LogLevel.Off, enableConsole: false },
    });
    return warn.mock.calls.map(([message]) => String(message)).filter((m) => m.includes('[frontmcp:dashboard]'));
  }

  it('warns once at startup when NODE_ENV is not set', async () => {
    delete process.env['NODE_ENV'];
    const warnings = await warningsWhenStarted({});
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('The dashboard at /dashboard is on without auth');
  });

  it('stays quiet with a dashboard token', async () => {
    delete process.env['NODE_ENV'];
    await expect(warningsWhenStarted({ auth: { enabled: true, token: 'secret-token' } })).resolves.toEqual([]);
  });
});
