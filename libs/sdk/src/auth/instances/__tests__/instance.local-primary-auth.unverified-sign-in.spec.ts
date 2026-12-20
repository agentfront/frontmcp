/**
 * LocalPrimaryAuth — without an `authenticate` verifier the sign-in page takes the typed email as the user, and a
 * linked provider does not change that unless `federatedAuth.subjectFrom: 'provider'` is set. The server says so at
 * startup, as an error in production.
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

  it('warns at startup that the typed email names the user', async () => {
    const notes = await notesFor({});
    expect(notes.warn).toHaveLength(1);
    expect(notes.warn[0]).toContain('Add authenticate to verify each sign-in.');
    expect(notes.warn[0]).not.toContain('provider');
  });

  it('says that a linked provider does not name the user, and names the option that makes it', async () => {
    const notes = await notesFor({ providers: [github] });
    expect(notes.warn).toHaveLength(1);
    expect(notes.warn[0]).toContain('the provider account does not name the user');
    expect(notes.warn[0]).toContain("federatedAuth.subjectFrom: 'provider'");
  });

  it('logs it as an error in production', async () => {
    process.env['NODE_ENV'] = 'production';
    process.env['JWT_SECRET'] = 'x'.repeat(48);
    const notes = await notesFor({});
    expect(notes.error).toHaveLength(1);
    expect(notes.warn).toHaveLength(0);
  });

  it.each([
    ['an authenticate verifier', { authenticate: async () => ({ ok: true }) }],
    ['providers that name the user', { providers: [github], federatedAuth: { subjectFrom: 'provider' } }],
  ])('stays quiet with %s', async (_label, options) => {
    const notes = await notesFor(options);
    expect(notes.warn).toHaveLength(0);
    expect(notes.error).toHaveLength(0);
  });
});
