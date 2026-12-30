/**
 * LocalPrimaryAuth.issuerFor — the issuer this server names for a request: in
 * discovery, on authorization responses and as the `iss` of its tokens, which
 * every verifier then requires (#269, #629). One order for every entry point,
 * the Node server and a Web fetch handler alike: a configured issuer, then a
 * pinned FRONTMCP_PUBLIC_URL, then the FRONTMCP_PUBLIC_HOST boot-time issuer,
 * then the request's own origin (the boot-time issuer without a request).
 */
import 'reflect-metadata';

import { ServerRequestTokens, type ServerRequest } from '../../../common';
import { LocalPrimaryAuth } from '../instance.local-primary-auth';

function createProviders(metadata: Record<string, unknown> = { http: { port: 3001 } }) {
  const logger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    verbose: jest.fn(),
    child: jest.fn().mockReturnThis(),
  };
  const activeScope = {
    logger,
    metadata,
    registryFlows: jest.fn().mockResolvedValue(undefined),
  };
  return {
    getActiveScope: () => activeScope,
    injectProvider: jest.fn(),
    addDynamicProviders: jest.fn().mockResolvedValue(undefined),
  } as never;
}

const scope = { fullPath: '/mcp', entryPath: '/mcp', routeBase: '', metadata: {}, onDispose: jest.fn() } as never;

async function makeAuth(
  options: Record<string, unknown>,
  metadata?: Record<string, unknown>,
): Promise<LocalPrimaryAuth> {
  const auth = new LocalPrimaryAuth(scope, createProviders(metadata), options as never);
  await auth.ready;
  return auth;
}

/** A request as the Web fetch handler builds it (it carries the native `Request`). */
function webRequest(url: string): ServerRequest {
  const parsed = new URL(url);
  const request = {
    method: 'POST',
    protocol: parsed.protocol.slice(0, -1),
    path: parsed.pathname,
    url: parsed.pathname,
    headers: { host: parsed.host },
    query: {},
  } as unknown as ServerRequest;
  (request as unknown as Record<PropertyKey, unknown>)[ServerRequestTokens.webRequest] = new Request(url);
  return request;
}

/** A request as the Node server hands it (no native `Request`). */
function nodeRequest(host: string): ServerRequest {
  return { method: 'POST', protocol: 'http', path: '/mcp', url: '/mcp', headers: { host }, query: {} } as never;
}

const ENV_KEYS = [
  'FRONTMCP_PUBLIC_URL',
  'FRONTMCP_PUBLIC_HOST',
  'PORT',
  'JWT_SECRET',
  'VERCEL',
  'VERCEL_ENV',
  'VERCEL_PROJECT_PRODUCTION_URL',
];
const VERCEL = { VERCEL: '1', VERCEL_ENV: 'production', VERCEL_PROJECT_PRODUCTION_URL: 'desk.example.org' };
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

/** Where the OAuth endpoints are, `/oauth/...`, is not where the issuer is when the server has an entry path. */
describe('the address a provider sends people back to', () => {
  const remote = {
    mode: 'remote',
    provider: 'https://idp.example.com',
    clientId: 'desk',
    providerConfig: { id: 'idp', discoveryEnabled: false },
  };
  const CALLBACK = '/oauth/provider/idp/callback';

  it.each([
    ['the public URL', { FRONTMCP_PUBLIC_URL: 'https://desk.example.com' }, {}, 'https://desk.example.com'],
    ['a public URL with a path', { FRONTMCP_PUBLIC_URL: 'https://example.com/desk/' }, {}, 'https://example.com/desk'],
    ['the public host', { FRONTMCP_PUBLIC_HOST: 'desk.example.com' }, {}, 'http://desk.example.com:3001'],
    ['nothing', {}, {}, 'http://localhost:3001'],
    ["Vercel's production address", VERCEL, {}, 'https://desk.example.org'],
    ['nothing off Vercel, with its variables', { ...VERCEL, VERCEL: undefined }, {}, 'http://localhost:3001'],
    ['nothing on a Vercel preview', { ...VERCEL, VERCEL_ENV: 'preview' }, {}, 'http://localhost:3001'],
    [
      'the public URL before the address of Vercel',
      { ...VERCEL, FRONTMCP_PUBLIC_URL: 'https://desk.example.com' },
      {},
      'https://desk.example.com',
    ],
    [
      'local.issuer before the address of Vercel',
      VERCEL,
      { local: { issuer: 'https://desk.example.com' } },
      'https://desk.example.com',
    ],
    ['local.issuer', {}, { local: { issuer: 'https://desk.example.com' } }, 'https://desk.example.com'],
    [
      'a local.issuer with the entry path',
      {},
      { local: { issuer: 'https://desk.example.com/mcp/' } },
      'https://desk.example.com',
    ],
    ['a local.issuer whose host is named like the entry path', {}, { local: { issuer: 'http://mcp' } }, 'http://mcp'],
    [
      'a local.issuer behind a proxy path',
      {},
      { local: { issuer: 'https://example.com/desk' } },
      'https://example.com/desk',
    ],
    [
      'local.issuer before the public URL',
      { FRONTMCP_PUBLIC_URL: 'https://other.example.com' },
      { local: { issuer: 'https://desk.example.com' } },
      'https://desk.example.com',
    ],
  ])('follows %s', async (_label, env, options, origin) => {
    Object.assign(process.env, env);
    const auth = await makeAuth({ ...remote, ...options });

    expect(auth.getProviderConfig('idp')?.callbackUrl).toBe(`${origin}${CALLBACK}`);
  });

  it('leaves the issuer that stored records are kept under as it is, so a new domain loses none of them', async () => {
    Object.assign(process.env, VERCEL);
    const auth = await makeAuth(remote);

    expect(auth.issuer).toBe('http://localhost:3001/mcp');
  });

  it("is the same for local mode's own providers", async () => {
    process.env['FRONTMCP_PUBLIC_URL'] = 'https://desk.example.com';
    const auth = await makeAuth({
      mode: 'local',
      providers: [
        {
          id: 'idp',
          authorizeUrl: 'https://idp.example.com/a',
          tokenUrl: 'https://idp.example.com/t',
          clientId: 'desk',
        },
      ],
    });

    expect(auth.getProviderConfig('idp')?.callbackUrl).toBe(`https://desk.example.com${CALLBACK}`);
  });

  it.each([
    [1, {}, {}],
    [1, { FRONTMCP_PUBLIC_HOST: 'desk.example.com' }, {}],
    [0, { FRONTMCP_PUBLIC_URL: 'https://desk.example.com' }, {}],
    [0, VERCEL, {}],
    [1, { ...VERCEL, FRONTMCP_PUBLIC_HOST: 'desk.example.com' }, {}],
    [0, {}, { local: { issuer: 'https://desk.example.com' } }],
  ])('gives %i warnings in production with %j and %j', async (warnings, env, options) => {
    Object.assign(process.env, env, { JWT_SECRET: 's'.repeat(32) });
    jest.replaceProperty(process, 'env', { ...process.env, NODE_ENV: 'production' });
    const providers = createProviders();
    const auth = new LocalPrimaryAuth(scope, providers, { ...remote, ...options, tokenStorage: 'memory' } as never);
    await auth.ready;
    jest.restoreAllMocks();

    const { warn } = (
      providers as unknown as { getActiveScope: () => { logger: { warn: jest.Mock } } }
    ).getActiveScope().logger;
    const messages = warn.mock.calls
      .map(([message]) => String(message))
      .filter((message) => message.includes('sends people back'));
    expect(messages).toHaveLength(warnings);
    expect(messages.every((message) => message.includes('FRONTMCP_PUBLIC_URL') && message.endsWith(CALLBACK))).toBe(
      true,
    );
  });

  it('is under the path of an app that signs in by itself', async () => {
    process.env['FRONTMCP_PUBLIC_URL'] = 'https://desk.example.com';
    const appScope = { fullPath: '/mcp/crm', entryPath: '/mcp', routeBase: '/crm', metadata: {}, onDispose: jest.fn() };
    const auth = new LocalPrimaryAuth(appScope as never, createProviders(), remote as never);
    await auth.ready;

    expect(auth.getProviderConfig('idp')?.callbackUrl).toBe(`https://desk.example.com/mcp/crm${CALLBACK}`);
  });
});

describe('LocalPrimaryAuth.issuerFor', () => {
  it('is the boot-time issuer without a request', async () => {
    const auth = await makeAuth({ mode: 'local' });

    expect(auth.issuerFor()).toBe('http://localhost:3001/mcp');
  });

  it('uses the port the server listens on when @FrontMcp has no http options (#766)', async () => {
    expect((await makeAuth({ mode: 'local' }, {})).issuerFor()).toBe('http://localhost:3000/mcp');

    process.env['PORT'] = '4123';
    expect((await makeAuth({ mode: 'local' }, {})).issuerFor()).toBe('http://localhost:4123/mcp');
  });

  it("is a Web request's own origin plus the scope path", async () => {
    const auth = await makeAuth({ mode: 'local' });

    expect(auth.issuerFor(webRequest('https://desk.example.com/mcp'))).toBe('https://desk.example.com/mcp');
  });

  it("is a Node request's own origin plus the scope path, as for a Web request (#629)", async () => {
    const auth = await makeAuth({ mode: 'local' });

    expect(auth.issuerFor(nodeRequest('desk.example.com'))).toBe('http://desk.example.com/mcp');
  });

  it.each([
    ['local.issuer', { mode: 'local', local: { issuer: 'https://auth.example.com' } }, 'https://auth.example.com'],
    ['a public-mode issuer', { mode: 'public', issuer: 'https://anon.example.com' }, 'https://anon.example.com'],
  ])('is the configured issuer (%s) for every request', async (_label, options, expected) => {
    const auth = await makeAuth(options);

    expect(auth.issuerFor(webRequest('https://desk.example.com/mcp'))).toBe(expected);
    expect(auth.issuerFor(nodeRequest('desk.example.com'))).toBe(expected);
  });

  it('drops a trailing slash from local.issuer, so the provider callback has no double slash', async () => {
    const auth = await makeAuth({
      mode: 'remote',
      provider: 'https://idp.example.com',
      clientId: 'desk',
      // The stand-in provider serves no metadata: keep the 1.x appended endpoints (BC2-024)
      providerConfig: { id: 'idp', discoveryEnabled: false },
      local: { issuer: 'https://desk.example.com/' },
    });

    expect(auth.issuerFor(webRequest('https://desk.example.com/mcp'))).toBe('https://desk.example.com');
    expect(auth.getProviderConfig('idp')?.callbackUrl).toBe('https://desk.example.com/oauth/provider/idp/callback');
  });

  it('is FRONTMCP_PUBLIC_URL plus the scope path when it is pinned', async () => {
    process.env['FRONTMCP_PUBLIC_URL'] = 'https://mcp.example.com/';
    const auth = await makeAuth({ mode: 'local' });

    expect(auth.issuerFor(webRequest('https://desk.example.com/mcp'))).toBe('https://mcp.example.com/mcp');
    expect(auth.issuerFor(nodeRequest('desk.example.com'))).toBe('https://mcp.example.com/mcp');
    expect(auth.issuerFor()).toBe('https://mcp.example.com/mcp');
  });

  it('puts FRONTMCP_PUBLIC_URL before FRONTMCP_PUBLIC_HOST (#629)', async () => {
    process.env['FRONTMCP_PUBLIC_URL'] = 'https://mcp.example.com';
    process.env['FRONTMCP_PUBLIC_HOST'] = 'boot.example.com';
    const auth = await makeAuth({ mode: 'local' });

    expect(auth.issuerFor(nodeRequest('desk.example.com'))).toBe('https://mcp.example.com/mcp');
  });

  it('keeps the boot-time issuer with FRONTMCP_PUBLIC_HOST, on both entry points', async () => {
    process.env['FRONTMCP_PUBLIC_HOST'] = 'mcp.example.com';
    const auth = await makeAuth({ mode: 'local' });

    expect(auth.issuerFor(webRequest('https://desk.example.com/mcp'))).toBe('http://mcp.example.com:3001/mcp');
    expect(auth.issuerFor(nodeRequest('desk.example.com'))).toBe('http://mcp.example.com:3001/mcp');
  });

  it('follows the request with expectedAudience, and accepts the issuer of every listed address', async () => {
    const auth = await makeAuth({ mode: 'local', expectedAudience: ['https://a.example.com/mcp'] });
    const atB = webRequest('https://b.example.com/mcp');

    expect(auth.issuerFor(atB)).toBe('https://b.example.com/mcp');
    expect(auth.acceptedIssuersFor(atB)).toEqual(
      expect.arrayContaining(['https://b.example.com/mcp', 'https://a.example.com/mcp', 'http://localhost:3001/mcp']),
    );
  });

  it('accepts only the one issuer when nothing lists other addresses, or something pins it', async () => {
    expect((await makeAuth({ mode: 'local' })).acceptedIssuersFor(nodeRequest('desk.example.com'))).toBe(
      'http://desk.example.com/mcp',
    );
    const configured = await makeAuth({
      mode: 'local',
      local: { issuer: 'https://auth.example.com' },
      expectedAudience: ['https://a.example.com/mcp'],
    });
    expect(configured.acceptedIssuersFor(nodeRequest('desk.example.com'))).toBe('https://auth.example.com');
  });

  it('signs and verifies with the same issuer for a Web request', async () => {
    const auth = await makeAuth({ mode: 'local' });
    const desk = auth.issuerFor(webRequest('https://desk.example.com/mcp'));
    const billing = auth.issuerFor(webRequest('https://billing.example.com/mcp'));
    const token = await auth.signAnonymousJwt({ audience: 'https://desk.example.com/mcp', issuer: desk });

    expect((await auth.verifyGatewayToken(token, desk, undefined, desk)).ok).toBe(true);
    expect((await auth.verifyGatewayToken(token, billing, undefined, billing)).ok).toBe(false);
    expect((await auth.verifyGatewayToken(token, desk)).ok).toBe(false);
  });
});

describe('LocalPrimaryAuth.assertionGrantResource', () => {
  it('is the request resource on the pinned issuer origin, keeping the scope path', async () => {
    const auth = await makeAuth({ mode: 'local', local: { issuer: 'https://auth.example.com' } });

    expect(auth.assertionGrantResource(webRequest('https://auth.example.com/mcp'))).toBe(
      'https://auth.example.com/mcp',
    );
    expect(auth.assertionGrantResource(webRequest('https://other.example/mcp'))).toBe('https://auth.example.com/mcp');
    expect(auth.assertionGrantResource(nodeRequest('other.example'))).toBe('https://auth.example.com/mcp');
  });

  it('keeps the path of a request whose Host is written longer than its canonical form', async () => {
    const auth = await makeAuth({ mode: 'local', local: { issuer: 'https://auth.example.com' } });

    expect(auth.assertionGrantResource(nodeRequest('other.example:80'))).toBe('https://auth.example.com/mcp');
    expect(auth.assertionGrantResource(nodeRequest('[0:0:0:0:0:0:0:1]:3000'))).toBe('https://auth.example.com/mcp');
  });

  it('is the request resource when nothing pins the issuer', async () => {
    const auth = await makeAuth({ mode: 'local' });

    expect(auth.assertionGrantResource(webRequest('https://desk.example.com/mcp'))).toBe(
      'https://desk.example.com/mcp',
    );
  });

  it('is the FRONTMCP_PUBLIC_URL resource when it pins the base URL', async () => {
    process.env['FRONTMCP_PUBLIC_URL'] = 'https://mcp.example.com';
    const auth = await makeAuth({ mode: 'local' });

    expect(auth.assertionGrantResource(webRequest('https://other.example/mcp'))).toBe('https://mcp.example.com/mcp');
  });
});
