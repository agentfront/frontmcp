/**
 * Skills HTTP `auth: 'bearer'`: the issuer's key set is fetched once and kept across requests, and a token names
 * `jwt.audience`, or without it the server's own address.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { createMockScopeEntry } from '../../__test-utils__';
import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import {
  App,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Skill,
  SkillContext,
  type FrontMcpConfigInput,
  type LogRecord,
} from '../../common';
import type { SkillsConfigOptions } from '../../common/types/options/skills-http';
import { AuthConfigurationError } from '../../errors';
import { createSkillHttpAuthValidator } from '../auth';
import { checkBearerAudience } from '../auth/skill-http-auth';

const ISSUER = 'https://idp.example.com';
const AUDIENCE = 'skills-api';
const NOTE = 'the server knows no address of its own';

@Skill({ name: 'guide', description: 'Onboarding guide', instructions: 'Guide steps.' })
class GuideSkill extends SkillContext {}

@App({ id: 'guides', name: 'Guides', skills: [GuideSkill] })
class GuidesApp {}

const logLines: string[] = [];

/** Keeps what the server logs at startup. */
@LogTransport({ name: 'SkillsBearerCapture', description: 'Captures log lines' })
class CaptureLogTransport extends LogTransportInterface {
  log(record: LogRecord): void {
    logLines.push(record.message);
  }
}

const servers: TestFetchServer[] = [];

afterAll(async () => {
  await disposeServers(servers);
});

function serve(jwt: Record<string, unknown>, config: Record<string, unknown> = {}): Promise<TestFetchServer> {
  logLines.length = 0;
  return createTestFetchServer({
    info: { name: 'skills-bearer', version: '1.0.0' },
    apps: [GuidesApp],
    logging: { level: LogLevel.Info, enableConsole: false, transports: [CaptureLogTransport] },
    skillsConfig: { enabled: true, auth: 'bearer', jwt },
    ...config,
  } as unknown as FrontMcpConfigInput).then((server) => {
    servers.push(server);
    return server;
  });
}

const jwksUrl = 'https://keys.example.com/jwks.json';
const realFetch = globalThis.fetch;
let keyFetches = 0;
let privateKey: CryptoKey;

beforeAll(async () => {
  const keys = await generateKeyPair('RS256');
  privateKey = keys.privateKey as CryptoKey;
  const publicJwk = { ...(await exportJWK(keys.publicKey)), kid: 'kid-1', alg: 'RS256', use: 'sig' } as JWK;
  // The key set answers from memory: no socket is opened
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url !== jwksUrl) return realFetch(input, init);
    keyFetches++;
    return Response.json({ keys: [publicJwk] });
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

const tokenFor = (audience: string) =>
  new SignJWT({ sub: 'ada' })
    .setProtectedHeader({ alg: 'RS256', kid: 'kid-1' })
    .setIssuer(ISSUER)
    .setAudience(audience)
    .setExpirationTime('1h')
    .sign(privateKey);

async function statusWith(server: TestFetchServer, audience: string, path = '/llm.txt'): Promise<number> {
  const headers = { authorization: `Bearer ${await tokenFor(audience)}` };
  return (await server.handler(new Request(`http://localhost${path}`, { headers }))).status;
}

describe('skills HTTP bearer key set', () => {
  it('fetches the keys once for many requests', async () => {
    const server = await serve({ issuer: ISSUER, audience: AUDIENCE, jwksUrl });
    keyFetches = 0;

    const statuses: number[] = [];
    for (let request = 0; request < 3; request++) {
      statuses.push(await statusWith(server, AUDIENCE));
    }

    expect(statuses).toEqual([200, 200, 200]);
    expect(keyFetches).toBe(1);
  });
});

describe('the audience of skills HTTP bearer without jwt.audience', () => {
  const env = { ...process.env };
  const config = { enabled: true, auth: 'bearer', jwt: { issuer: ISSUER } } as SkillsConfigOptions;

  beforeEach(() => {
    process.env['NODE_ENV'] = 'production';
    delete process.env['FRONTMCP_DEV'];
    delete process.env['FRONTMCP_PUBLIC_URL'];
    delete process.env['FRONTMCP_ALLOWED_HOSTS'];
    delete process.env['FRONTMCP_TRUST_PROXY'];
  });

  afterEach(() => {
    process.env = { ...env };
  });

  it('is the loopback address of the server in development and tests', async () => {
    process.env = { ...env };
    const server = await serve({ issuer: ISSUER, jwksUrl }, { http: { port: 4310 } });

    expect(await statusWith(server, 'http://localhost:4310')).toBe(200);
    expect(await statusWith(server, AUDIENCE)).toBe(401);
    expect(logLines.filter((line) => line.includes(NOTE))).toEqual([]);
  });

  it('is FRONTMCP_PUBLIC_URL, with the entry path of the server and without it', async () => {
    process.env['FRONTMCP_PUBLIC_URL'] = 'https://desk.example.com';
    process.env['MCP_SESSION_SECRET'] = 'a-session-secret-for-this-spec-of-48-characters!';
    const server = await serve({ issuer: ISSUER, jwksUrl }, { http: { entryPath: '/mcp' } });

    expect(await statusWith(server, 'https://desk.example.com/mcp', '/mcp/llm.txt')).toBe(200);
    expect(await statusWith(server, 'https://desk.example.com', '/mcp/llm.txt')).toBe(200);
    expect(await statusWith(server, AUDIENCE, '/mcp/llm.txt')).toBe(401);
  });

  it("has the scheme of the connection behind a proxy that ends TLS, or the one that a trusted proxy's header names", async () => {
    process.env['FRONTMCP_ALLOWED_HOSTS'] = 'desk.example.com';
    process.env['MCP_SESSION_SECRET'] = 'a-session-secret-for-this-spec-of-48-characters!';
    const server = await serve({ issuer: ISSUER, jwksUrl });
    const statusBehindProxy = async (audience: string) => {
      const headers = { authorization: `Bearer ${await tokenFor(audience)}`, 'x-forwarded-proto': 'https' };
      return (await server.handler(new Request('http://desk.example.com/llm.txt', { headers }))).status;
    };

    expect(await statusBehindProxy('http://desk.example.com')).toBe(200);
    expect(await statusBehindProxy('https://desk.example.com')).toBe(401);

    process.env['FRONTMCP_TRUST_PROXY'] = 'true';
    expect(await statusBehindProxy('https://desk.example.com')).toBe(200);
    expect(await statusBehindProxy('http://desk.example.com')).toBe(401);
  });

  it('is asked for at startup when several allowed hosts could be it', () => {
    process.env['FRONTMCP_ALLOWED_HOSTS'] = 'desk.example.com,docs.example.com';
    const scope = createMockScopeEntry();

    expect(() => checkBearerAudience(config, scope)).toThrow(AuthConfigurationError);
    expect(() => checkBearerAudience(config, scope)).toThrow('Set skillsConfig.jwt.audience');
    expect(checkBearerAudience({ ...config, jwt: { issuer: ISSUER, audience: AUDIENCE } }, scope)).toBeUndefined();
  });

  it('is named in a startup warning when the server knows no address', () => {
    expect(checkBearerAudience(config, createMockScopeEntry())).toContain(NOTE);

    process.env['FRONTMCP_ALLOWED_HOSTS'] = 'desk.example.com';
    expect(checkBearerAudience(config, createMockScopeEntry())).toBeUndefined();
  });

  it.each([
    ['inherit', { auth: 'inherit' }],
    ['api-key', { auth: 'api-key', apiKeys: ['key'] }],
    ['public', { auth: 'public' }],
  ])('is not needed for %s', (_label, skillsConfig) => {
    expect(checkBearerAudience(skillsConfig as SkillsConfigOptions, createMockScopeEntry())).toBeUndefined();
  });

  it('is what the caller of the validator gives', async () => {
    process.env = { ...env };
    const skillsConfig = { ...config, jwt: { issuer: ISSUER, jwksUrl } };
    const headers = { authorization: `Bearer ${await tokenFor('https://desk.example.com')}` };

    const named = createSkillHttpAuthValidator(skillsConfig, undefined, ['https://desk.example.com']);
    expect(await named?.validate({ headers })).toEqual({ authorized: true });
    const unnamed = createSkillHttpAuthValidator(skillsConfig);
    expect(await unnamed?.validate({ headers })).toMatchObject({ authorized: false, statusCode: 500 });
  });
});
