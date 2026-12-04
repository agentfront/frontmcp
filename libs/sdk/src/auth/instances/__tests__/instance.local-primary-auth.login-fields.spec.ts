/**
 * LocalPrimaryAuth — `login.fields` replace the email input of the built-in sign-in page. Without an `authenticate`
 * verifier, a field named `email` or `requireEmail: false`, every sign-in is refused with "Email is required", so
 * the server says so once at startup.
 */
import 'reflect-metadata';

import { LocalPrimaryAuth } from '../instance.local-primary-auth';

const NOTE = 'auth.login.fields replace the email input';

async function warningsFor(options: Record<string, unknown>): Promise<string[]> {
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
    ...options,
  } as never);
  await auth.ready;
  return warn.mock.calls.map(([message]) => String(message)).filter((message) => message.includes(NOTE));
}

const API_KEY = { apiKey: { type: 'password', label: 'API Key', required: true } };

describe('LocalPrimaryAuth — login.fields without a way to give an email', () => {
  it('warns at startup when nothing can satisfy the email the callback requires', async () => {
    await expect(warningsFor({ login: { fields: API_KEY } })).resolves.toHaveLength(1);
  });

  it.each([
    ['an authenticate verifier', { login: { fields: API_KEY }, authenticate: async () => ({ ok: true }) }],
    ['a field named email', { login: { fields: { ...API_KEY, email: { type: 'email', label: 'Email' } } } }],
    ['requireEmail: false', { login: { fields: API_KEY }, requireEmail: false }],
    ['a page of its own', { login: { fields: API_KEY, render: () => '<form></form>' } }],
    ['no custom fields', { login: { title: 'Sign in' } }],
  ])('does not warn with %s', async (_label, options) => {
    await expect(warningsFor(options)).resolves.toHaveLength(0);
  });
});
