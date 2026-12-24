/**
 * A request handed to a fetch handler inside another request, as a tool does that asks a server of its own process.
 *
 * It is a request like one from outside: a route admits it by the headers it was sent with, and it has the bindings it was
 * sent with. The request it was sent from goes on.
 */
import 'reflect-metadata';

import { AsyncLocalStorage } from 'node:async_hooks';

import { type AuthInfo } from '@frontmcp/protocol';
import { runOutsideRequest } from '@frontmcp/utils';

import {
  createTestCallers,
  RequestCounter,
  seenRequest,
  SeenRequestTool,
  type SeenRequest,
  type TestCallers,
} from '../../__test-utils__/helpers/callers.helpers';
import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import {
  App,
  HttpRoute,
  HttpRouteContext,
  LogLevel,
  skill,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
  type ServerRequest,
} from '../../common';
import { FrontMcpContextStorage } from '../../context';
import { type Scope } from '../../scope/scope.instance';
import { runHttpRequestFlowWeb, runMatchingHttpFlowWeb, type WebFetchHandler } from '../web-fetch-handler';
import { serveHttpRouteWeb } from '../web-http-route';

const storage = new FrontMcpContextStorage();
/** A store of the application around the server. */
const hostStore = new AsyncLocalStorage<string>();

/** What the `combine` tool sends in the middle of its work, and what it was answered. */
let send: () => Promise<Response>;
let answered: { status: number; body: string } | undefined;

interface Combined {
  before: SeenRequest;
  after: SeenRequest;
  caller: string;
}

/** Sends a request in the middle of its work, and says whose request it runs in before and after. */
@Tool({ name: 'combine', inputSchema: {} })
class CombineTool extends ToolContext {
  async execute(): Promise<Combined> {
    const before = await seenRequest(this);
    const response = await send();
    answered = { status: response.status, body: await response.text() };
    await this.progress(1, 1, 'combined');
    return {
      before,
      after: await seenRequest(this),
      caller: this.auth.isAnonymous ? 'nobody' : this.auth.user.sub,
    };
  }
}

@Tool({ name: 'region', inputSchema: {} })
class RegionTool extends ToolContext {
  async execute() {
    return { region: this.workerEnv?.['REGION'] ?? 'none', host: hostStore.getStore() ?? 'none' };
  }
}

abstract class WhoRoute extends HttpRouteContext {
  async handle() {
    return seenRequest(this) as never;
  }
}

@HttpRoute({ method: 'GET', path: '/who' })
class PublicWhoRoute extends WhoRoute {}

@HttpRoute({ method: 'GET', path: '/me', auth: 'bearer' })
class SignedInWhoRoute extends WhoRoute {}

const Guide = skill({ name: 'guide', description: 'How to combine', instructions: 'Combine them.' } as never);

@App({
  id: 'desk',
  name: 'Desk',
  tools: [CombineTool, SeenRequestTool, RegionTool],
  providers: [RequestCounter],
  routes: [PublicWhoRoute, SignedInWhoRoute],
  skills: [Guide],
} as never)
class DeskApp {}

const configOf = (name: string, callers: TestCallers): FrontMcpConfigInput =>
  ({
    info: { name, version: '1.0.0' },
    apps: [DeskApp],
    auth: { ...(callers.auth as object), allowAnonymous: true },
    logging: { level: LogLevel.Off },
    skillsConfig: { enabled: true, auth: 'inherit' },
    health: { readyz: { enabled: true }, probes: [{ name: 'desk', check: async () => ({ status: 'healthy' }) }] },
    http: { routes: [{ method: 'GET', path: '/plain', fetch: async () => Response.json({ ok: true }) }] },
  }) as unknown as FrontMcpConfigInput;

describe('a request sent to a fetch handler inside another request', () => {
  let callers: TestCallers;
  let desk: TestFetchServer;
  /** Another server of the same process. */
  let shop: TestFetchServer;

  beforeAll(async () => {
    callers = await createTestCallers(['reader', 'service']);
    desk = await createTestFetchServer(configOf('desk', callers));
    shop = await createTestFetchServer(configOf('shop', callers));
  });

  afterAll(() => disposeServers([desk, shop]));

  beforeEach(() => {
    answered = undefined;
  });

  const scopeOf = (server: TestFetchServer) => server.instance.getScopes()[0] as Scope;

  /** `combine` as `caller`, which sends `request` in the middle; what it saw, and the progress its client was told. */
  async function combine(caller: string, request: () => Promise<Response>) {
    send = request;
    const { message, notifications } = await rpc20260728(
      desk.handler,
      'tools/call',
      { name: 'combine', arguments: {} },
      { headers: callers.headersOf(caller), meta: { progressToken: 'p-1' } },
    );
    const output = message.result?.['structuredContent'] as unknown as Combined | undefined;
    if (!output) throw new Error(`combine did not finish: ${JSON.stringify(message)}`);
    return { ...output, told: notifications.map(({ params }) => params?.['message']) };
  }

  /** A tool call as MCP 2025-06-18 without a session sends it. */
  const olderCall = (handler: WebFetchHandler, name: string, headers: Record<string, string>, env?: unknown) =>
    handler(
      new Request('http://localhost/', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18',
          ...headers,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }),
      }),
      undefined,
      env,
    );

  const get = (handler: WebFetchHandler, path: string, headers: Record<string, string>) =>
    handler(new Request(`http://localhost${path}`, { headers }));

  describe.each([
    ['a public route', '/who'],
    ['a route of the config', '/plain'],
    ['the readiness probe', '/readyz'],
  ])('for %s', (_what, path) => {
    it.each(['its own server', 'another server'])('is answered by %s, and the tool goes on', async (target) => {
      const { handler } = target === 'its own server' ? desk : shop;

      const { before, after, ...rest } = await combine('reader', () =>
        get(handler, path, callers.headersOf('service')),
      );

      expect(answered?.status).toBe(200);
      expect(after).toEqual(before);
      expect(rest).toEqual({ caller: 'reader', told: ['combined'] });
    });
  });

  describe('for a caller', () => {
    it.each<[string, () => Promise<Response>]>([
      ['a route for signed-in callers', () => get(shop.handler, '/me', callers.headersOf('service'))],
      ['a tool', () => olderCall(shop.handler, 'seen_request', callers.headersOf('service'))],
    ])('is answered by %s as a request of the caller it names', async (_what, request) => {
      await combine('reader', request);

      expect(answered?.status).toBe(200);
      expect(answered?.body).toMatch(/"caller\\?":\\?"service/);
    });

    it('is refused by a route for signed-in callers when it carries no token', async () => {
      const { caller } = await combine('reader', () => get(shop.handler, '/me', callers.headersOf('nobody')));

      expect({ caller, status: answered?.status }).toEqual({ caller: 'reader', status: 401 });
    });

    it('has the bindings it was sent with, or none', async () => {
      const regionOf = async (env?: unknown) => {
        await combine('reader', () => olderCall(shop.handler, 'region', callers.headersOf('service'), env));
        return /"region\\?":\\?"(\w+)/.exec(answered?.body ?? '')?.[1];
      };

      expect([await regionOf({ REGION: 'eu' }), await regionOf()]).toEqual(['eu', 'none']);
    });
  });

  it('keeps a store of the application around the server readable', async () => {
    const response = await hostStore.run('embedding app', () => olderCall(shop.handler, 'region', {}));

    expect(await response.text()).toContain('embedding app');
  });

  describe('served without the handler around it', () => {
    /** A request of `outer`, and what it holds once `work` is done. */
    async function insideRequest<T>(work: () => Promise<T>) {
      const authInfo = { user: { sub: 'outer', iss: 'https://idp.example' } } as Partial<AuthInfo>;
      return runOutsideRequest(() =>
        storage.run({ sessionId: 'outer-session', scopeId: 'outer', authInfo }, async () => {
          const result = await work();
          return { result, goesOnAs: storage.getStoreOrThrow().authInfo.user?.sub };
        }),
      );
    }

    const requestTo = (path: string) =>
      new Request(`http://localhost${path}`, { headers: callers.headersOf('service') });

    it('runs the http:request flow in a request of its own', async () => {
      const { result, goesOnAs } = await insideRequest(() =>
        runHttpRequestFlowWeb(
          scopeOf(shop),
          new Request('http://localhost/', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
              'mcp-protocol-version': '2025-06-18',
              ...callers.headersOf('service'),
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name: 'seen_request', arguments: {} },
            }),
          }),
        ),
      );

      expect(await result?.text()).toMatch(/"caller\\?":\\?"service/);
      expect(goesOnAs).toBe('outer');
    });

    it('runs the flow that claims a path in a request of its own', async () => {
      const { result, goesOnAs } = await insideRequest(() =>
        runMatchingHttpFlowWeb(scopeOf(shop), requestTo('/skills')),
      );

      expect({ status: result?.status, goesOnAs }).toEqual({ status: 200, goesOnAs: 'outer' });
    });

    it('runs the handler of a registered route outside the request around it', async () => {
      const handler = async (
        _request: ServerRequest,
        response: { status(code: number): { json(body: unknown): void } },
      ) => response.status(200).json({ request: storage.getStore()?.sessionId ?? 'none' });
      const route = { method: 'GET', path: '/plain', handler } as never;
      const request = { method: 'GET', path: '/plain', headers: {} } as unknown as ServerRequest;

      const { result } = await insideRequest(() => serveHttpRouteWeb([route], request, scopeOf(shop).logger));

      expect(await result?.json()).toEqual({ request: 'none' });
    });
  });
});
