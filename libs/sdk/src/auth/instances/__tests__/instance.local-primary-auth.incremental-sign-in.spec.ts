/**
 * LocalPrimaryAuth — with incremental authorization on and `incrementalAuth.requireSignIn` not set, an "authorize this
 * app" link of local mode adds the app without a sign-in. The server says so once at startup; `requireSignIn: true` is
 * quiet, and so is remote mode, whose links always sign the user in at the provider.
 */
import 'reflect-metadata';

import { LocalPrimaryAuth } from '../instance.local-primary-auth';

const NOTE = 'incrementalAuth.requireSignIn: true';

const remote = { mode: 'remote', provider: 'https://idp.example.com', clientId: 'desk-upstream' };

function warningsFor(options: Record<string, unknown>): string[] {
  const warn = jest.fn();
  const logger: Record<string, unknown> = {
    info: jest.fn(),
    warn,
    error: jest.fn(),
    debug: jest.fn(),
    verbose: jest.fn(),
  };
  logger['child'] = () => logger;
  const providers = {
    getActiveScope: () => ({
      logger,
      metadata: { http: { port: 3001 } },
      registryFlows: jest.fn().mockResolvedValue(undefined),
    }),
    injectProvider: jest.fn(),
    addDynamicProviders: jest.fn().mockResolvedValue(undefined),
  } as never;
  const auth = new LocalPrimaryAuth({ fullPath: '', onDispose: jest.fn() } as never, providers, {
    mode: 'local',
    authenticate: async () => ({ ok: true }),
    ...options,
  } as never);
  void auth.ready.catch(() => undefined);
  return warn.mock.calls.map(([message]) => String(message)).filter((message) => message.includes(NOTE));
}

describe('LocalPrimaryAuth — incremental authorization without a sign-in', () => {
  it.each([
    ['local mode', {}],
    ['requireSignIn: false', { incrementalAuth: { enabled: true, requireSignIn: false } }],
  ])('warns once at startup in %s', (_label, options) => {
    const warnings = warningsFor({ incrementalAuth: { enabled: true }, ...options });

    expect(warnings).toEqual([
      'incrementalAuth is enabled: whoever opens an "authorize this app" link first, within its 5 minutes, adds the ' +
        "app to that user's grant without signing in. Set incrementalAuth.requireSignIn: true to ask for a sign-in " +
        'as the same user (the default in 2.0).',
    ]);
  });

  it.each([
    ['requireSignIn: true', { incrementalAuth: { enabled: true, requireSignIn: true } }],
    ['remote mode', { ...remote, incrementalAuth: { enabled: true } }],
    ['requireSignIn: true in remote mode', { ...remote, incrementalAuth: { enabled: true, requireSignIn: true } }],
    ['incremental authorization off', { incrementalAuth: { enabled: false } }],
    ['no incrementalAuth', {}],
  ])('stays quiet with %s', (_label, options) => {
    expect(warningsFor(options)).toEqual([]);
  });
});
