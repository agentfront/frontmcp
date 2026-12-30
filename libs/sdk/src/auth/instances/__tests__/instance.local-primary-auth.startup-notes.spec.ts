/** LocalPrimaryAuth: what a server says once at startup about a setting whose 2.0 default differs. */
import 'reflect-metadata';

import { LocalPrimaryAuth } from '../instance.local-primary-auth';

const remote = { mode: 'remote', provider: 'https://idp.example.com', clientId: 'desk-upstream' };

function warningsWith(note: string, options: Record<string, unknown>, future: object = {}): string[] {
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
      metadata: { http: { port: 3001 }, future },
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
  return warn.mock.calls.map(([message]) => String(message)).filter((message) => message.includes(note));
}

describe('accounts of login.subject that differ in letter case only', () => {
  const NOTE = 'Set ignoreCase: false there';
  const perAccount = { strategy: 'per-account', fromField: 'apiKey' };

  it('are named with the option that tells them apart', () => {
    const warnings = warningsWith(NOTE, { login: { subject: perAccount } });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('all values of "apiKey"');
  });

  it.each([
    ['ignoreCase: false', { ...perAccount, ignoreCase: false }],
    ['ignoreCase: true', { ...perAccount, ignoreCase: true }],
    ['per-session', { ...perAccount, strategy: 'per-session' }],
    ['no subject', undefined],
  ])('are not named with %s', (_label, subject) => {
    expect(warningsWith(NOTE, { login: { subject } })).toEqual([]);
  });

  it('are not named in remote mode, which has no login page', () => {
    expect(warningsWith(NOTE, remote)).toEqual([]);
  });
});

describe('sign-ins of remote mode that a client can refresh without end', () => {
  const NOTE = 'future: { limitGrantAge: true }';

  it('are named with the option that ends them', () => {
    expect(warningsWith(NOTE, remote)).toHaveLength(1);
  });

  it('are not named with the option, nor in local mode', () => {
    expect(warningsWith(NOTE, remote, { limitGrantAge: true })).toEqual([]);
    expect(warningsWith(NOTE, {})).toEqual([]);
  });
});
