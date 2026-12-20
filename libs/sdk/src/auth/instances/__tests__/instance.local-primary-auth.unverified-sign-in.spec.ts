/**
 * LocalPrimaryAuth — without an `authenticate` verifier or a provider that names the user, the sign-in page takes the
 * typed email as the user. A production server refuses to start unless `login: { unverified: true }` accepts that;
 * development warns. Providers name the user unless `federatedAuth.subjectFrom: 'email'` is set.
 */
import 'reflect-metadata';

import { LocalPrimaryAuth } from '../instance.local-primary-auth';

const NOTE = 'the email typed on the sign-in page names the user';

const github = {
  id: 'github',
  authorizeUrl: 'https://github.example.com/authorize',
  tokenUrl: 'https://github.example.com/token',
  clientId: 'github-client',
};

async function notesFor(options: Record<string, unknown>): Promise<{ warn: string[]; error: string[] }> {
  const warn = jest.fn();
  const error = jest.fn();
  const logger: Record<string, unknown> = { info: jest.fn(), warn, error, debug: jest.fn(), verbose: jest.fn() };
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
  await auth.ready.catch(() => undefined);
  const matching = (calls: unknown[][]) => calls.map(([message]) => String(message)).filter((m) => m.includes(NOTE));
  return { warn: matching(warn.mock.calls), error: matching(error.mock.calls) };
}

describe('LocalPrimaryAuth — sign-in without a verifier', () => {
  const nodeEnv = process.env['NODE_ENV'];
  const jwtSecret = process.env['JWT_SECRET'];

  afterEach(() => {
    process.env['NODE_ENV'] = nodeEnv;
    if (jwtSecret === undefined) delete process.env['JWT_SECRET'];
    else process.env['JWT_SECRET'] = jwtSecret;
  });

  const inProduction = (nodeEnvValue?: string) => {
    if (nodeEnvValue === undefined) delete process.env['NODE_ENV'];
    else process.env['NODE_ENV'] = nodeEnvValue;
    process.env['JWT_SECRET'] = 'x'.repeat(48);
  };

  it('warns at startup in development that the typed email names the user', async () => {
    const notes = await notesFor({});
    expect(notes.warn).toHaveLength(1);
    expect(notes.warn[0]).toContain('Add authenticate to verify each sign-in');
    expect(notes.warn[0]).toContain('login: { unverified: true }');
    expect(notes.warn[0]).not.toContain('provider');
  });

  it("says that subjectFrom: 'email' does not let the provider account name the user", async () => {
    const notes = await notesFor({ providers: [github], federatedAuth: { subjectFrom: 'email' } });
    expect(notes.warn).toHaveLength(1);
    expect(notes.warn[0]).toContain("federatedAuth.subjectFrom: 'email' names users by that email");
  });

  it.each([
    ['NODE_ENV production', 'production'],
    ['NODE_ENV unset', undefined],
  ])('refuses to start in production (%s), with the same text', async (_label, value) => {
    inProduction(value);
    await expect(notesFor({})).rejects.toThrow(NOTE);
    await expect(notesFor({ providers: [github], federatedAuth: { subjectFrom: 'email' } })).rejects.toThrow(
      "federatedAuth.subjectFrom: 'email'",
    );
  });

  it.each([
    ['an authenticate verifier', { authenticate: async () => ({ ok: true }) }],
    ['providers, which name the user by default', { providers: [github] }],
    [
      "providers with subjectFrom: 'provider' (the 1.15 opt-in)",
      { providers: [github], federatedAuth: { subjectFrom: 'provider' } },
    ],
    ['login: { unverified: true }', { login: { unverified: true } }],
  ])('starts in production and stays quiet with %s', async (_label, options) => {
    inProduction('production');
    const notes = await notesFor(options);
    expect(notes.warn).toHaveLength(0);
    expect(notes.error).toHaveLength(0);
  });
});
