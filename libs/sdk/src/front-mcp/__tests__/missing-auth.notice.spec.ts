import 'reflect-metadata';

import {
  App,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  type FrontMcpConfigInput,
  type LogRecord,
} from '../../common';
import { FrontMcpInstance } from '../front-mcp';
import { warnWithoutAuth } from '../missing-auth.notice';

@App({ id: 'desk', name: 'Desk', auth: { mode: 'public' } })
class DeskApp {}

@App({ id: 'billing', name: 'Billing' })
class BillingApp {}

const warnings: string[] = [];

@LogTransport({ name: 'MissingAuthWarnings', description: 'Keeps the warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn) warnings.push(record.message);
  }
}

describe('a server that sets no auth', () => {
  const savedEnvironment = process.env['NODE_ENV'];
  afterEach(() => {
    process.env['NODE_ENV'] = savedEnvironment;
  });

  function warningsOf(config: Parameters<typeof warnWithoutAuth>[0], environment = 'production'): string[] {
    process.env['NODE_ENV'] = environment;
    const warn = jest.fn();
    warnWithoutAuth(config, { warn });
    return warn.mock.calls.map(([message]) => message);
  }

  it('is told once in production that it is open to everyone', () => {
    expect(warningsOf({ apps: [DeskApp] })).toEqual([expect.stringMatching(/^This server sets no auth/)]);
  });

  it('is told nothing in development, or once auth is set, also to public', () => {
    expect(warningsOf({ apps: [DeskApp] }, 'development')).toEqual([]);
    expect(warningsOf({ auth: { mode: 'public' }, apps: [DeskApp] })).toEqual([]);
  });

  it('with splitByApp, hears only about the apps without their own', () => {
    expect(warningsOf({ splitByApp: true, apps: [DeskApp] })).toEqual([]);
    expect(warningsOf({ splitByApp: true, apps: [DeskApp, BillingApp] })).toEqual([
      expect.stringMatching(/^The apps "billing" set no auth/),
    ]);
  });

  it('is told by the entries that serve HTTP', async () => {
    process.env['NODE_ENV'] = 'production';
    const config = {
      info: { name: 'desk', version: '1.0.0' },
      apps: [BillingApp],
      logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
    } as FrontMcpConfigInput;

    await FrontMcpInstance.createFetchHandler(config);

    expect(
      warnings.filter((message) => message.includes('set no auth') || message.includes('sets no auth')),
    ).toHaveLength(1);
  });
});
