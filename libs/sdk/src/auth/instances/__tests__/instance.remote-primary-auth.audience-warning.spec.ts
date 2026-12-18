/**
 * RemotePrimaryAuth — the startup warning of a transparent server whose token audience is not configured.
 *
 * Without `expectedAudience`, `FRONTMCP_PUBLIC_URL` or allowed hosts, a token's audience is checked against the
 * host each request names. 1.12.x keeps that and warns once at startup; 1.13 refuses such tokens.
 */
import 'reflect-metadata';

import { severalAllowedHostsStrictWarning, severalAllowedHostsWarning } from '../../request-host-checks';
import { RemotePrimaryAuth } from '../instance.remote-primary-auth';

function startServer(
  options: {
    expectedAudience?: string;
    allowedHosts?: string[];
    protectionOff?: boolean;
    audienceFromRequestHost?: boolean;
    requireAudience?: boolean;
    clientId?: string;
    resourceMetadata?: { clientId?: string | true; audience?: string | true };
    strictRequestHost?: boolean;
  } = {},
) {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), verbose: jest.fn() };
  const dnsRebindingProtection = {
    ...(options.allowedHosts && { allowedHosts: options.allowedHosts }),
    ...(options.protectionOff && { enabled: false }),
  };
  const scope = {
    logger,
    metadata: {
      http: { security: { dnsRebindingProtection } },
      ...(options.strictRequestHost && { future: { strictRequestHost: true } }),
    },
    registryFlows: jest.fn().mockResolvedValue(undefined),
  };
  const providers = { getActiveScope: () => scope, injectProvider: jest.fn() };
  const auth = new RemotePrimaryAuth(
    scope as never,
    providers as never,
    {
      mode: 'transparent',
      provider: 'https://idp.example.com',
      ...(options.expectedAudience !== undefined && { expectedAudience: options.expectedAudience }),
      ...(options.audienceFromRequestHost !== undefined && {
        audienceFromRequestHost: options.audienceFromRequestHost,
      }),
      ...(options.requireAudience !== undefined && { requireAudience: options.requireAudience }),
      ...(options.clientId && { clientId: options.clientId }),
      ...(options.resourceMetadata && { resourceMetadata: options.resourceMetadata }),
    } as never,
  );
  return { auth, warn: logger.warn, info: logger.info };
}

describe('RemotePrimaryAuth — warning for a token audience that is not configured', () => {
  const originalEnv = {
    FRONTMCP_PUBLIC_URL: process.env['FRONTMCP_PUBLIC_URL'],
    FRONTMCP_ALLOWED_HOSTS: process.env['FRONTMCP_ALLOWED_HOSTS'],
  };

  beforeEach(() => {
    delete process.env['FRONTMCP_PUBLIC_URL'];
    delete process.env['FRONTMCP_ALLOWED_HOSTS'];
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(originalEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });

  it.each([
    ['test', "accepted only for this server's loopback address (NODE_ENV is development or test)"],
    ['development', "accepted only for this server's loopback address (NODE_ENV is development or test)"],
    ['production', 'refused (NODE_ENV is not development or test)'],
    [undefined, 'refused (NODE_ENV is not development or test)'],
  ])('warns once at startup with NODE_ENV %s that tokens with an aud are %s', async (nodeEnv, accepted) => {
    const original = process.env['NODE_ENV'];
    if (nodeEnv === undefined) delete process.env['NODE_ENV'];
    else process.env['NODE_ENV'] = nodeEnv;
    try {
      const { auth, warn } = startServer();
      await auth.ready;

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain(`tokens that carry an aud claim are ${accepted}`);
      expect(warn.mock.calls[0][0]).toContain('auth.expectedAudience');
    } finally {
      process.env['NODE_ENV'] = original;
    }
  });

  it('warns once at startup that the request host decides the audience with audienceFromRequestHost', async () => {
    const { auth, warn } = startServer({ audienceFromRequestHost: true });
    await auth.ready;

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('host the request names, which the client chooses');
    expect(warn.mock.calls[0][0]).toContain('auth.expectedAudience');
  });

  it('does not warn with auth.expectedAudience', async () => {
    const { auth, warn } = startServer({ expectedAudience: 'https://mcp.example.com' });
    await auth.ready;

    expect(warn).not.toHaveBeenCalled();
  });

  it('does not warn with FRONTMCP_PUBLIC_URL', async () => {
    process.env['FRONTMCP_PUBLIC_URL'] = 'https://mcp.example.com';
    const { auth, warn } = startServer();
    await auth.ready;

    expect(warn).not.toHaveBeenCalled();
  });

  it('does not warn with security.dnsRebindingProtection.allowedHosts', async () => {
    const { auth, warn } = startServer({ allowedHosts: ['mcp.example.com'] });
    await auth.ready;

    expect(warn).not.toHaveBeenCalled();
  });

  it('warns when hosts are listed but DNS-rebinding protection is off', async () => {
    process.env['FRONTMCP_ALLOWED_HOSTS'] = 'mcp.example.com';
    const { auth, warn } = startServer({ allowedHosts: ['mcp.example.com'], protectionOff: true });
    await auth.ready;

    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('starts, and warns, where there is no process (a browser or a Worker)', async () => {
    const runtime = globalThis as { process?: unknown };
    const nodeProcess = runtime.process;
    const { auth, warn } = startServer();
    runtime.process = undefined;
    try {
      await auth.ready;
    } finally {
      runtime.process = nodeProcess;
    }

    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('does not warn with FRONTMCP_ALLOWED_HOSTS', async () => {
    process.env['FRONTMCP_ALLOWED_HOSTS'] = 'mcp.example.com';
    const { auth, warn } = startServer();
    await auth.ready;

    expect(warn).not.toHaveBeenCalled();
  });
});

describe('RemotePrimaryAuth — warning for allowed hosts that name several hosts', () => {
  const originalEnv = {
    FRONTMCP_PUBLIC_URL: process.env['FRONTMCP_PUBLIC_URL'],
    FRONTMCP_ALLOWED_HOSTS: process.env['FRONTMCP_ALLOWED_HOSTS'],
  };

  beforeEach(() => {
    delete process.env['FRONTMCP_PUBLIC_URL'];
    delete process.env['FRONTMCP_ALLOWED_HOSTS'];
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('warns once that a token for any of them is accepted, naming expectedAudience and the opt-in', async () => {
    const { auth, warn } = startServer({ allowedHosts: ['desk.example.com', 'billing.example.com:8443'] });
    await auth.ready;

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe(severalAllowedHostsWarning(['desk.example.com', 'billing.example.com']));
    expect(warn.mock.calls[0][0]).toContain('auth.expectedAudience');
    expect(warn.mock.calls[0][0]).toContain('future: { strictRequestHost: true }');
  });

  it('warns the same for hosts from FRONTMCP_ALLOWED_HOSTS', async () => {
    process.env['FRONTMCP_ALLOWED_HOSTS'] = 'desk.example.com,billing.example.com';
    const { auth, warn } = startServer();
    await auth.ready;

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe(severalAllowedHostsWarning(['desk.example.com', 'billing.example.com']));
  });

  it('with future.strictRequestHost, warns instead that tokens with an aud are refused', async () => {
    const { auth, warn } = startServer({
      allowedHosts: ['desk.example.com', 'billing.example.com'],
      strictRequestHost: true,
    });
    await auth.ready;

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe(severalAllowedHostsStrictWarning(['desk.example.com', 'billing.example.com']));
  });

  it.each<[string, Parameters<typeof startServer>[0]]>([
    ['one host beside loopback names', { allowedHosts: ['desk.example.com', 'desk.example.com:8443', 'localhost'] }],
    ['loopback names only', { allowedHosts: ['localhost:3000', '127.0.0.1:3000', '[::1]:3000'] }],
    [
      'auth.expectedAudience',
      { allowedHosts: ['desk.example.com', 'billing.example.com'], expectedAudience: 'https://desk.example.com' },
    ],
    [
      'audienceFromRequestHost',
      { allowedHosts: ['desk.example.com', 'billing.example.com'], audienceFromRequestHost: true },
    ],
    [
      'DNS-rebinding protection off',
      { allowedHosts: ['desk.example.com', 'billing.example.com'], protectionOff: true },
    ],
  ])('says nothing about several hosts with %s', async (_label, options) => {
    const { auth, warn } = startServer(options);
    await auth.ready;

    const messages = warn.mock.calls.map((call) => String(call[0]));
    expect(messages.filter((message) => message.includes('the allowed hosts'))).toEqual([]);
    expect(messages.filter((message) => message.includes('future.strictRequestHost'))).toEqual([]);
  });

  it('says nothing about several hosts with FRONTMCP_PUBLIC_URL', async () => {
    process.env['FRONTMCP_PUBLIC_URL'] = 'https://desk.example.com';
    const { auth, warn } = startServer({ allowedHosts: ['desk.example.com', 'billing.example.com'] });
    await auth.ready;

    expect(warn).not.toHaveBeenCalled();
  });
});

describe('RemotePrimaryAuth — warning for a resourceMetadata.clientId with no client id to publish (#1360)', () => {
  const audience = 'https://mcp.example.com';

  it('warns when resourceMetadata.clientId is true and auth.clientId is not set', async () => {
    const { auth, warn } = startServer({ expectedAudience: audience, resourceMetadata: { clientId: true } });
    await auth.ready;

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('auth.resourceMetadata.clientId is true but auth.clientId is not set');
  });

  it.each([
    ['true with auth.clientId', { clientId: 'lens-cli', resourceMetadata: { clientId: true as const } }],
    ['a client id of its own', { resourceMetadata: { clientId: 'lens-cli' } }],
  ])('does not warn when resourceMetadata.clientId is %s', async (_name, options) => {
    const { auth, warn } = startServer({ expectedAudience: audience, ...options });
    await auth.ready;

    expect(warn).not.toHaveBeenCalled();
  });
});

describe('RemotePrimaryAuth — the startup message about tokens with no aud claim', () => {
  const audience = 'https://mcp.example.com';

  it('says that such tokens are refused, and how to accept them, when requireAudience is not set', async () => {
    const { auth, warn, info } = startServer({ expectedAudience: audience });
    await auth.ready;

    expect(warn).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(expect.stringContaining('set auth.requireAudience: false to accept them'));
  });

  it('warns that such tokens are accepted with requireAudience: false', async () => {
    const { auth, warn } = startServer({ expectedAudience: audience, requireAudience: false });
    await auth.ready;

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('auth.requireAudience is false');
  });

  it('says nothing about it with requireAudience: true', async () => {
    const { auth, warn, info } = startServer({ expectedAudience: audience, requireAudience: true });
    await auth.ready;

    expect(warn).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalledWith(expect.stringContaining('requireAudience'));
  });
});
