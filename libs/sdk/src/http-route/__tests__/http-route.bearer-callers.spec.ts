/**
 * Which callers an `@HttpRoute({ auth: 'bearer' })` serves: a caller the server's auth admits without signing in only
 * when the route sets `allowAnonymous`, every request counted against a `throttle.global` limit of its caller, and a
 * token's app grant and consent applied to the routes of each app as to its tools.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { useMidRateLimitWindow } from '../../__test-utils__/helpers/rate-limit-window.helpers';
import type { ConsentMetadata, LocalPrimaryAuth } from '../../auth/instances/instance.local-primary-auth';
import { App, HttpRoute, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { HttpRouteContext } from '../../common/interfaces/http-route.interface';

const PROVIDER = 'https://idp.example.com';
const AUDIENCE = 'https://mcp.example.com';

@HttpRoute({ method: 'GET', path: '/api/me', auth: 'bearer' })
class MeRoute extends HttpRouteContext {
  handle() {
    return { sub: this.auth.user.sub };
  }
}

@HttpRoute({ method: 'GET', path: '/api/status', auth: 'bearer', allowAnonymous: true })
class StatusRoute extends HttpRouteContext {
  handle() {
    return { anonymous: this.auth.isAnonymous };
  }
}

@App({ id: 'api', name: 'api', routes: [MeRoute, StatusRoute] })
class ApiApp {}

@Tool({ name: 'list_notes', inputSchema: {} })
class ListNotesTool extends ToolContext {
  async execute() {
    return { notes: [] };
  }
}

@Tool({ name: 'list_tasks', inputSchema: {} })
class ListTasksTool extends ToolContext {
  async execute() {
    return { tasks: [] };
  }
}

@HttpRoute({ method: 'GET', path: '/api/notes', auth: 'bearer' })
class NotesRoute extends HttpRouteContext {
  handle() {
    return { notes: [] };
  }
}

@HttpRoute({ method: 'GET', path: '/api/tasks', auth: 'bearer' })
class TasksRoute extends HttpRouteContext {
  handle() {
    return { tasks: [] };
  }
}

@App({ id: 'notes', name: 'Notes', tools: [ListNotesTool], routes: [NotesRoute] })
class NotesApp {}

@App({ id: 'tasks', name: 'Tasks', tools: [ListTasksTool], routes: [TasksRoute] })
class TasksApp {}

describe("@HttpRoute({ auth: 'bearer' }) callers", () => {
  const servers: TestFetchServer[] = [];
  let publicJwk: JWK;
  let privateKey: CryptoKey;

  const mint = (sub: string) =>
    new SignJWT({ sub })
      .setProtectedHeader({ alg: 'RS256', kid: 'idp-kid' })
      .setIssuer(PROVIDER)
      .setAudience(AUDIENCE)
      .setExpirationTime('1h')
      .sign(privateKey);

  const transparent = () => ({
    mode: 'transparent',
    provider: PROVIDER,
    expectedAudience: AUDIENCE,
    providerConfig: { id: 'idp', jwks: { keys: [publicJwk] } },
  });

  async function serve(config: Record<string, unknown>) {
    const server = await createTestFetchServer({
      info: { name: 'bearer-callers', version: '1.0.0' },
      logging: { level: LogLevel.Off },
      apps: [ApiApp],
      ...config,
    } as unknown as FrontMcpConfigInput);
    servers.push(server);
    return {
      server,
      send: (path: string, token?: string) =>
        server.handler(
          new Request(`http://localhost${path}`, token ? { headers: { authorization: `Bearer ${token}` } } : {}),
        ),
    };
  }

  beforeAll(async () => {
    const keys = await generateKeyPair('RS256');
    privateKey = keys.privateKey as CryptoKey;
    publicJwk = { ...(await exportJWK(keys.publicKey)), kid: 'idp-kid', alg: 'RS256', use: 'sig' } as JWK;
  });

  afterAll(async () => {
    await disposeServers(servers);
  });

  describe('on a server whose auth also admits callers without a token', () => {
    let send: (path: string, token?: string) => Promise<Response>;

    beforeAll(async () => {
      ({ send } = await serve({ auth: { ...transparent(), allowAnonymous: true } }));
    });

    it('answers 401 with the challenge of the MCP endpoint to a request without a token', async () => {
      const response = await send('/api/me');

      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toContain('resource_metadata=');
    });

    it('serves a signed-in caller', async () => {
      const response = await send('/api/me', await mint('ada'));

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ sub: 'ada' });
    });

    it('serves a caller without a token on a route with allowAnonymous', async () => {
      const response = await send('/api/status');

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ anonymous: true });
    });
  });

  it('answers 401 to a request without a token on a route with allowAnonymous when the server requires a token', async () => {
    const { send } = await serve({ auth: transparent() });

    expect((await send('/api/status')).status).toBe(401);
  });

  describe('with a throttle.global limit per user', () => {
    useMidRateLimitWindow(60_000);

    it("counts each caller's requests to bearer routes against its own budget", async () => {
      const { send } = await serve({
        auth: transparent(),
        throttle: { enabled: true, global: { maxRequests: 2, windowMs: 60_000, partitionBy: 'userId' } },
      });
      const ada = await mint('ada');

      const adaStatuses: number[] = [];
      for (let request = 0; request < 3; request++) adaStatuses.push((await send('/api/me', ada)).status);
      const bobStatus = (await send('/api/me', await mint('bob'))).status;

      expect(adaStatuses).toEqual([200, 200, 429]);
      expect(bobStatus).toBe(200);
    });

    it('counts a request refused for its token against a limit keyed by a function, and a served one once', async () => {
      const { send } = await serve({
        auth: transparent(),
        throttle: { enabled: true, global: { maxRequests: 4, windowMs: 60_000, partitionBy: () => 'everyone' } },
      });
      const ada = await mint('ada');

      const statuses: number[] = [];
      for (const token of [undefined, 'not-a-token', ada, ada, ada])
        statuses.push((await send('/api/me', token)).status);

      expect(statuses).toEqual([401, 401, 200, 200, 429]);
    });
  });

  describe("with a token's app grant and consent", () => {
    async function localServer(auth: Record<string, unknown>) {
      const { server, send } = await serve({
        apps: [NotesApp, TasksApp],
        auth: { mode: 'local', expectedAudience: AUDIENCE, ...auth },
      });
      const localAuth = server.instance.getScopes()[0].auth as unknown as LocalPrimaryAuth;
      const issuer = localAuth.issuerFor({
        headers: { host: 'localhost' },
        protocol: 'http',
        path: '/',
        url: '/',
      } as never);
      const tokenWith = (grant: ConsentMetadata) =>
        localAuth.signAccessToken({ sub: 'ada' }, ['read'], AUDIENCE, grant, issuer);
      return { send, tokenWith };
    }

    it('serves the routes of the apps a token is authorized for, and answers 403 for the others', async () => {
      const { send, tokenWith } = await localServer({ incrementalAuth: { enabled: true } });
      const token = await tokenWith({ authorizedAppIds: ['notes'] });

      expect((await send('/api/notes', token)).status).toBe(200);
      expect((await send('/api/tasks', token)).status).toBe(403);
    });

    it('serves the routes of the apps whose tools the person selected on the consent screen', async () => {
      const { send, tokenWith } = await localServer({ consent: { enabled: true } });
      const token = await tokenWith({ consentEnabled: true, selectedToolIds: ['list_notes'] });

      expect((await send('/api/notes', token)).status).toBe(200);
      expect((await send('/api/tasks', token)).status).toBe(403);
    });
  });
});
