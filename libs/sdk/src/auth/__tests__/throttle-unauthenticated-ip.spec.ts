/**
 * `throttle.global.unauthenticated: 'ip'`: with a limit partitioned by `'session'`, `'userId'` or `'tenant'`, a
 * request without a verified caller (discovery, OAuth, a bearer route or MCP request refused for its token) counts
 * under its client IP; a verified caller still counts under its own identity.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { useMidRateLimitWindow } from '../../__test-utils__/helpers/rate-limit-window.helpers';
import {
  App,
  HttpRoute,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
  type LogRecord,
} from '../../common';
import { HttpRouteContext } from '../../common/interfaces/http-route.interface';

const PROVIDER = 'https://idp.example.com';
const AUDIENCE = 'https://mcp.example.com';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return 'pong';
  }
}

@HttpRoute({ method: 'GET', path: '/api/me', auth: 'bearer' })
class MeRoute extends HttpRouteContext {
  handle() {
    return { sub: this.auth.user.sub };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool], routes: [MeRoute] })
class DeskApp {}

const servers: TestFetchServer[] = [];
const logLines: string[] = [];

/** Keeps what the server logs at startup. */
@LogTransport({ name: 'ThrottleCapture', description: 'Captures log lines' })
class CaptureLogTransport extends LogTransportInterface {
  log(record: LogRecord): void {
    logLines.push(record.message);
  }
}
let publicJwk: JWK;
let privateKey: CryptoKey;

beforeAll(async () => {
  const keys = await generateKeyPair('RS256');
  privateKey = keys.privateKey as CryptoKey;
  publicJwk = { ...(await exportJWK(keys.publicKey)), kid: 'idp-kid', alg: 'RS256', use: 'sig' } as JWK;
});

afterAll(async () => {
  await disposeServers(servers);
});

const mint = (sub: string) =>
  new SignJWT({ sub })
    .setProtectedHeader({ alg: 'RS256', kid: 'idp-kid' })
    .setIssuer(PROVIDER)
    .setAudience(AUDIENCE)
    .setExpirationTime('1h')
    .sign(privateKey);

async function serve(global: Record<string, unknown>) {
  const server = await createTestFetchServer({
    info: { name: 'throttle-unauthenticated', version: '1.0.0' },
    logging: { level: LogLevel.Off },
    apps: [DeskApp],
    auth: {
      mode: 'transparent',
      provider: PROVIDER,
      expectedAudience: AUDIENCE,
      providerConfig: { id: 'idp', jwks: { keys: [publicJwk] } },
    },
    throttle: { enabled: true, global: { maxRequests: 2, windowMs: 60_000, ...global } },
  } as unknown as FrontMcpConfigInput);
  servers.push(server);
  const from = (ip: string) => ({ remoteAddr: { hostname: ip } }) as never;
  return {
    get: (ip: string, path: string, token?: string) =>
      server.handler(
        new Request(`http://localhost${path}`, token ? { headers: { authorization: `Bearer ${token}` } } : {}),
        from(ip),
      ),
    mcp: (ip: string, token: string) =>
      server.handler(
        new Request('http://localhost/', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'spec', version: '1' } },
          }),
        }),
        from(ip),
      ),
  };
}

async function statuses(send: () => Promise<Response>, times: number): Promise<number[]> {
  const result: number[] = [];
  for (let i = 0; i < times; i++) result.push((await send()).status);
  return result;
}

describe("throttle.global.unauthenticated: 'ip'", () => {
  useMidRateLimitWindow(60_000);

  it('counts discovery requests under the client IP', async () => {
    const { get } = await serve({ partitionBy: 'userId', unauthenticated: 'ip' });
    const path = '/.well-known/oauth-protected-resource';

    expect(await statuses(() => get('198.51.100.1', path), 3)).toEqual([200, 200, 429]);
    expect((await get('198.51.100.2', path)).status).toBe(200);
  });

  it('counts MCP requests answered 401 under the client IP', async () => {
    const { mcp } = await serve({ partitionBy: 'userId', unauthenticated: 'ip' });

    expect(await statuses(() => mcp('198.51.100.1', 'not-a-token'), 3)).toEqual([401, 401, 429]);
    expect((await mcp('198.51.100.2', 'not-a-token')).status).toBe(401);
  });

  it('counts a bearer route request refused for its token under the client IP', async () => {
    const { get } = await serve({ partitionBy: 'userId', unauthenticated: 'ip' });

    expect(await statuses(() => get('198.51.100.1', '/api/me', 'not-a-token'), 3)).toEqual([401, 401, 429]);
  });

  it('still counts a verified caller under its own identity, not the IP its refused requests used up', async () => {
    const { get, mcp } = await serve({ partitionBy: 'userId', unauthenticated: 'ip' });
    await statuses(() => mcp('198.51.100.1', 'not-a-token'), 3);
    const ada = await mint('ada');

    expect(await statuses(() => get('198.51.100.1', '/api/me', ada), 3)).toEqual([200, 200, 429]);
  });

  it('without it, counts MCP requests answered 401 in one budget every address shares, as before', async () => {
    const { mcp } = await serve({ partitionBy: 'userId' });

    expect(await statuses(() => mcp('198.51.100.1', 'not-a-token'), 3)).toEqual([401, 401, 429]);
    expect((await mcp('198.51.100.2', 'not-a-token')).status).toBe(429);
  });

  it('leaves requests without a verified caller uncounted without it, as before', async () => {
    const { get } = await serve({ partitionBy: 'userId' });

    expect(await statuses(() => get('198.51.100.1', '/.well-known/oauth-protected-resource'), 3)).toEqual([
      200, 200, 200,
    ]);
  });
});

describe('the startup warning for requests without a verified caller', () => {
  const NOTE = 'requests without a verified caller are not limited per caller';

  async function startupLines(global: Record<string, unknown>): Promise<string[]> {
    logLines.length = 0;
    servers.push(
      await createTestFetchServer({
        info: { name: 'throttle-startup', version: '1.0.0' },
        logging: { level: LogLevel.Info, enableConsole: false, transports: [CaptureLogTransport] },
        apps: [DeskApp],
        throttle: { enabled: true, global: { maxRequests: 10, windowMs: 60_000, ...global } },
      } as unknown as FrontMcpConfigInput),
    );
    return logLines.filter((line) => line.includes(NOTE));
  }

  it.each(['session', 'userId', 'tenant'])("names partitionBy '%s' and the option that counts them", async (key) => {
    const lines = await startupLines({ partitionBy: key });

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`partitionBy is '${key}'`);
    expect(lines[0]).toContain("throttle.global.unauthenticated: 'ip'");
  });

  it.each<[string, Record<string, unknown>]>([
    ['the opt-in', { partitionBy: 'userId', unauthenticated: 'ip' }],
    ['a global partition', { partitionBy: 'global' }],
    ['an ip partition', { partitionBy: 'ip' }],
    ['a function partition', { partitionBy: () => 'everyone' }],
  ])('stays quiet with %s', async (_label, global) => {
    await expect(startupLines(global)).resolves.toEqual([]);
  });
});
