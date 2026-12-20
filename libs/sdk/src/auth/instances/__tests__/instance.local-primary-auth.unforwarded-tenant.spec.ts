/**
 * LocalPrimaryAuth in remote mode — the token carries only the provider claims `providerConfig.forwardClaims` names,
 * so an `auth.tenant` claim it does not name never resolves, and every token would be refused. The server refuses to
 * start; with `tenantRequired: false` it says so at startup.
 */
import 'reflect-metadata';

import { LocalPrimaryAuth } from '../instance.local-primary-auth';

const NOTE = 'in remote mode the token carries only the provider claims';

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
    mode: 'remote',
    provider: 'https://auth.example.com',
    clientId: 'remote-client',
    ...options,
  } as never);
  await auth.ready.catch(() => undefined);
  return warn.mock.calls.map(([message]) => String(message)).filter((message) => message.includes(NOTE));
}

describe('LocalPrimaryAuth — remote mode tenant claim', () => {
  it.each<[string, Record<string, unknown>]>([
    ['no forwardClaims', {}],
    ['forwardClaims that leave it out', { providerConfig: { forwardClaims: ['roles'] } }],
    ['forwardClaims that rename it', { providerConfig: { forwardClaims: { org_id: 'organization' } } }],
  ])('refuses to start with %s', async (_label, options) => {
    await expect(warningsFor({ tenant: 'org_id', ...options })).rejects.toThrow(
      "auth.tenant is 'org_id', but in remote mode the token carries only the provider claims",
    );
  });

  it('warns with tenantRequired: false', async () => {
    const warnings = await warningsFor({ tenant: 'org_id', tenantRequired: false });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("auth.tenant is 'org_id'");
    expect(warnings[0]).toContain('every caller resolves to no tenant');
  });

  it.each<[string, Record<string, unknown>]>([
    ['forwarded by name', { tenant: 'org_id', providerConfig: { forwardClaims: ['org_id'] } }],
    ['forwarded under that name', { tenant: 'tenant', providerConfig: { forwardClaims: { org_id: 'tenant' } } }],
    ['a dot path into a forwarded claim', { tenant: 'org.id', providerConfig: { forwardClaims: ['org'] } }],
    ['the subject this server writes', { tenant: 'sub' }],
    ['the subject id this server writes', { tenant: 'sub_id' }],
    ['the email this server writes', { tenant: 'email' }],
    ['a function', { tenant: () => 'acme' }],
    ['no tenant', {}],
  ])('stays quiet for a tenant %s', async (_label, options) => {
    await expect(warningsFor(options)).resolves.toEqual([]);
  });
});
