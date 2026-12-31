/**
 * LocalPrimaryAuth — with incremental authorization on and `incrementalAuth.requireSignIn: false`, an "authorize this
 * app" link of local mode adds the app without a sign-in. The server says so once at startup; the default (a sign-in)
 * is quiet, and so is remote mode, whose links always sign the user in at the provider.
 */
import 'reflect-metadata';

import { LocalPrimaryAuth } from '../instance.local-primary-auth';

const NOTE = 'incrementalAuth.requireSignIn is false';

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
  it('warns once at startup in local mode with requireSignIn: false', () => {
    const warnings = warningsFor({ incrementalAuth: { enabled: true, requireSignIn: false } });

    expect(warnings).toEqual([
      'incrementalAuth.requireSignIn is false: whoever opens an "authorize this app" link first, within its 5 ' +
        "minutes, adds the app to that user's grant without signing in. Remove requireSignIn: false to ask for a " +
        'sign-in as the same user outside the browser that signed them in.',
    ]);
  });

  it.each([
    ['the default', { incrementalAuth: { enabled: true } }],
    ['the default in remote mode', { ...remote, incrementalAuth: { enabled: true } }],
    ['requireSignIn: true (the 1.15 opt-in)', { incrementalAuth: { enabled: true, requireSignIn: true } }],
    ['requireSignIn: true in remote mode', { ...remote, incrementalAuth: { enabled: true, requireSignIn: true } }],
    ['requireSignIn: false in remote mode', { ...remote, incrementalAuth: { enabled: true, requireSignIn: false } }],
    ['incremental authorization off', { incrementalAuth: { enabled: false } }],
    ['no incrementalAuth', {}],
  ])('stays quiet with %s', (_label, options) => {
    expect(warningsFor(options)).toEqual([]);
  });
});
