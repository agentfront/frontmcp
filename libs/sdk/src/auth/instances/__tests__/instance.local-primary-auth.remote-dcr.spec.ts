/**
 * Remote mode's `dcr`: the registration policy of the server's own `POST /oauth/register`, as in local mode. It turns
 * registration on in production, seeds its allowlists and pre-registered clients, and limits registrations per IP.
 */
import 'reflect-metadata';

import { remoteAuthSchema } from '@frontmcp/auth';

import { LocalPrimaryAuth } from '../instance.local-primary-auth';

function createProviders() {
  const logger: Record<string, unknown> = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  logger['child'] = () => logger;
  return {
    getActiveScope: () => ({
      logger,
      metadata: { http: { port: 3001 } },
      registryFlows: jest.fn().mockResolvedValue(undefined),
    }),
    injectProvider: jest.fn(),
    addDynamicProviders: jest.fn().mockResolvedValue(undefined),
  } as never;
}

async function remoteAuth(dcr?: Record<string, unknown>) {
  const options = remoteAuthSchema.parse({
    mode: 'remote',
    provider: 'https://idp.example.com',
    clientId: 'remote-client',
    providerConfig: { discoveryEnabled: false },
    ...(dcr && { dcr }),
  });
  const auth = new LocalPrimaryAuth(
    { fullPath: '', onDispose: jest.fn(), metadata: { info: { name: 'Test Server' } } } as never,
    createProviders(),
    options as never,
  );
  await auth.ready;
  return auth;
}

describe('remote mode dcr', () => {
  const env = { NODE_ENV: process.env['NODE_ENV'], JWT_SECRET: process.env['JWT_SECRET'] };
  beforeEach(() => {
    process.env['JWT_SECRET'] = 'remote-dcr-spec-signing-key-of-32-chars';
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('turns registration on in production, with its allowlist and pre-registered clients', async () => {
    process.env['NODE_ENV'] = 'production';
    const auth = await remoteAuth({
      enabled: true,
      allowedRedirectUris: ['https://claude.ai/api/mcp/auth_callback'],
      initialAccessToken: 'registration-secret',
      clients: [{ clientId: 'desk', redirectUris: ['https://desk.example.com/cb'] }],
    });

    expect(auth.isDcrEnabled()).toBe(true);
    expect(auth.dcrClientRegistry.isRedirectUriAllowed('https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(auth.dcrClientRegistry.isRedirectUriAllowed('https://evil.example.com/cb')).toBe(false);
    expect(auth.dcrClientRegistry.requiresInitialAccessToken()).toBe(true);
    expect(auth.dcrClientRegistry.has('desk')).toBe(true);
  });

  it('keeps the development default without dcr: on in development, off in production', async () => {
    process.env['NODE_ENV'] = 'production';
    expect((await remoteAuth()).isDcrEnabled()).toBe(false);
    process.env['NODE_ENV'] = 'development';
    expect((await remoteAuth()).isDcrEnabled()).toBe(true);
  });

  it('limits registrations per client IP with dcr.rateLimit', async () => {
    const auth = await remoteAuth({ rateLimit: { maxRequests: 2, windowMs: 60_000 } });

    const results: Array<Awaited<ReturnType<typeof auth.checkDcrRegistrationRate>>> = [];
    for (let i = 0; i < 3; i++) results.push(await auth.checkDcrRegistrationRate('203.0.113.7'));
    const other = await auth.checkDcrRegistrationRate('203.0.113.8');

    expect(results.map((result) => result?.allowed)).toEqual([true, true, false]);
    expect(results[2]?.retryAfterMs).toBeGreaterThan(0);
    expect(other?.allowed).toBe(true);
  });

  it('counts nothing without dcr.rateLimit', async () => {
    await expect(
      (await remoteAuth({ enabled: true })).checkDcrRegistrationRate('203.0.113.7'),
    ).resolves.toBeUndefined();
  });
});
