/**
 * In production the address of a provider is https, or http on a loopback host: the endpoints of `auth.providers` and
 * of remote mode, the provider of transparent mode, and the keys of `skillsConfig.jwt`. Startup names the address.
 */
import 'reflect-metadata';

import { type SkillsConfigOptions } from '../../../common/types/options/skills-http';
import { AuthConfigurationError } from '../../../errors';
import { assertBearerKeysAddress } from '../../../skill/auth/skill-http-auth';
import { LocalPrimaryAuth } from '../instance.local-primary-auth';
import { RemotePrimaryAuth } from '../instance.remote-primary-auth';

const RULE = 'must be an https URL in production; only a loopback address may use http';

function startWith(options: Record<string, unknown>): Promise<void> {
  const logger: Record<string, unknown> = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  logger['child'] = () => logger;
  const scope = {
    fullPath: '',
    logger,
    onDispose: jest.fn(),
    metadata: { info: { name: 'Test Server' }, http: { port: 3001 } },
    registryFlows: jest.fn().mockResolvedValue(undefined),
  };
  const providers = {
    getActiveScope: () => scope,
    injectProvider: jest.fn(),
    addDynamicProviders: jest.fn().mockResolvedValue(undefined),
  };
  const Auth = options['mode'] === 'transparent' ? RemotePrimaryAuth : LocalPrimaryAuth;
  return new Auth(scope as never, providers as never, options as never).ready;
}

const local = (addresses: Record<string, string>) => ({
  mode: 'local',
  providers: [
    {
      id: 'crm',
      clientId: 'desk',
      authorizeUrl: 'https://crm.corp.example/authorize',
      tokenUrl: 'https://crm.corp.example/token',
      ...addresses,
    },
  ],
});

const remote = (provider: string, providerConfig: Record<string, unknown> = {}) => ({
  mode: 'remote',
  provider,
  clientId: 'desk',
  providerConfig: { id: 'idp', ...providerConfig },
});

const transparent = (provider: string) => ({ mode: 'transparent', provider, expectedAudience: 'https://desk.example' });

describe('provider addresses in production', () => {
  const env = { NODE_ENV: process.env['NODE_ENV'], JWT_SECRET: process.env['JWT_SECRET'] };

  beforeEach(() => {
    process.env['NODE_ENV'] = 'production';
    process.env['JWT_SECRET'] = 'provider-address-spec-key-of-32-chars';
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('this spec has no network'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it.each([
    [
      'a linked provider, its token endpoint',
      local({ tokenUrl: 'http://crm.corp.example/token' }),
      `Provider "crm": the token endpoint http://crm.corp.example/token ${RULE}`,
    ],
    [
      'a linked provider, its userinfo endpoint',
      local({ userInfoEndpoint: 'http://crm.corp.example/me' }),
      `Provider "crm": the userinfo endpoint http://crm.corp.example/me ${RULE}`,
    ],
    [
      'remote mode that reads metadata',
      remote('http://idp.corp.example'),
      `Provider "idp": the issuer (auth.provider) http://idp.corp.example ${RULE}`,
    ],
    [
      'remote mode without metadata',
      remote('http://idp.corp.example', { discoveryEnabled: false }),
      `Provider "idp": the issuer (auth.provider) http://idp.corp.example ${RULE}`,
    ],
    [
      'remote mode without metadata, whose endpoints are set',
      remote('http://idp.corp.example', {
        discoveryEnabled: false,
        authEndpoint: 'https://idp.corp.example/authorize',
        tokenEndpoint: 'https://idp.corp.example/token',
        userInfoEndpoint: 'https://idp.corp.example/userinfo',
      }),
      `Provider "idp": the issuer (auth.provider) http://idp.corp.example ${RULE}`,
    ],
    ['transparent mode', transparent('http://idp.corp.example'), `auth.provider http://idp.corp.example ${RULE}`],
  ])('refuses http at startup for %s', async (_name, options, message) => {
    await expect(startWith(options)).rejects.toThrow(new AuthConfigurationError(message));
    expect(fetch).not.toHaveBeenCalled();
  });

  it('starts with https addresses, and with http ones on a loopback host', async () => {
    await expect(startWith(local({}))).resolves.toBeUndefined();
    await expect(startWith(local({ tokenUrl: 'http://127.0.0.1:9400/token' }))).resolves.toBeUndefined();
    await expect(startWith(remote('http://localhost:9400', { discoveryEnabled: false }))).resolves.toBeUndefined();
    await expect(startWith(transparent('http://127.0.0.1:9400'))).resolves.toBeUndefined();
  });

  it('starts with any http address outside production', async () => {
    process.env['NODE_ENV'] = 'development';

    await expect(startWith(local({ tokenUrl: 'http://crm.corp.example/token' }))).resolves.toBeUndefined();
    await expect(startWith(transparent('http://idp.corp.example'))).resolves.toBeUndefined();
  });

  it('refuses http for the keys of skillsConfig.jwt, and names the option they come from', () => {
    const skills = (jwt: SkillsConfigOptions['jwt']) => ({ enabled: true, auth: 'bearer', jwt }) as SkillsConfigOptions;
    const issuer = 'https://idp.corp.example';

    expect(() => assertBearerKeysAddress(skills({ issuer, jwksUrl: 'http://keys.corp.example/keys' }))).toThrow(
      `skillsConfig.jwt.jwksUrl: the address of its keys, http://keys.corp.example/keys, ${RULE}`,
    );
    expect(() => assertBearerKeysAddress(skills({ issuer: 'http://idp.corp.example' }))).toThrow(
      `skillsConfig.jwt.issuer: the address of its keys, http://idp.corp.example/.well-known/jwks.json, ${RULE}`,
    );
    expect(() => assertBearerKeysAddress(skills({ issuer }))).not.toThrow();
    expect(() => assertBearerKeysAddress({ enabled: true, auth: 'public' } as SkillsConfigOptions)).not.toThrow();
  });
});
