/**
 * The views of a live route, on Node's AsyncLocalStorage and on the browser async context.
 *
 * A view is made again when something is published on the route's topics. It is made for the reader of the stream, in a
 * request of that reader with providers of its own, which a tool that the view calls runs in too.
 */
import 'reflect-metadata';

import { randomUUID } from '@frontmcp/utils';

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
import { OpenSseStream } from '../../__test-utils__/helpers/open-sse-stream.helpers';
import { App, HttpRoute, HttpRouteContext, Tool, ToolContext } from '../../common';
import { resourceStore } from '../../resource/materialized';

interface View {
  /** `this.auth` of the route. */
  reader: string;
  /** The request-scoped counter of the route itself. */
  counter: number;
  /** The request a tool of the view runs in. */
  tool: SeenRequest;
  lastOrder: string;
}

const store = resourceStore({ coalesceMs: 0 });
let lastOrder = 'none';

const sse = { store, topics: ['orders'], coalesceMs: 0, heartbeatMs: 30_000 };

abstract class OrdersRoute extends HttpRouteContext {
  async handle() {
    const counter = this.get(RequestCounter).number;
    return { reader: this.auth.user.sub, counter, tool: await seenRequest(this), lastOrder } satisfies View as never;
  }
}

@HttpRoute({ method: 'GET', path: '/live/orders', auth: 'bearer', sse })
class LiveOrders extends OrdersRoute {}

/** Lists the tools for the caller, whom the server's auth has to admit first. */
@Tool({ name: 'list_catalog', inputSchema: {} })
class ListCatalogTool extends ToolContext {
  async execute() {
    const request = { method: 'tools/list' as const, params: {} };
    const ctx = { authInfo: this.getAuthInfo() };
    const { tools } = await this.scope.runFlowForOutput('tools:list-tools', { request, ctx });
    return { listed: tools.length };
  }
}

@HttpRoute({ method: 'GET', path: '/live/catalog', auth: 'public', sse })
class LiveCatalog extends OrdersRoute {
  override async handle() {
    await this.callTool('list_catalog', {});
    return super.handle();
  }
}

@Tool({ name: 'place_order', inputSchema: {} })
class PlaceOrderTool extends ToolContext {
  async execute() {
    lastOrder = randomUUID();
    await store.publish('orders');
    return { placed: lastOrder };
  }
}

@App({
  id: 'shop',
  name: 'Shop',
  tools: [SeenRequestTool, ListCatalogTool, PlaceOrderTool],
  routes: [LiveOrders, LiveCatalog],
  providers: [RequestCounter],
})
class ShopApp {}

export function describeLiveRouteRequests(runtime: string): void {
  describe(`the views of a live route (${runtime})`, () => {
    let callers: TestCallers;
    let server: TestFetchServer;
    let stream: OpenSseStream<View>;

    beforeAll(async () => {
      callers = await createTestCallers(['reader']);
      server = await createTestFetchServer({
        info: { name: 'live-orders', version: '1.0.0' },
        apps: [ShopApp],
        auth: callers.auth,
      });
    });

    afterEach(() => stream.close());

    afterAll(async () => {
      await disposeServers([server]);
      await store.close();
    });

    /** The reader opens a live route, and waits for the view that is sent at once. */
    async function open(path = '/live/orders', headers = callers.headersOf('reader')): Promise<void> {
      stream = new OpenSseStream<View>(await server.handler(new Request(`http://localhost${path}`, { headers })));
      await stream.until((views) => views.length === 1);
    }

    /** The reader places an order, which their open stream shows. */
    async function order(): Promise<void> {
      const { message } = await rpc20260728(
        server.handler,
        'tools/call',
        { name: 'place_order', arguments: {} },
        { headers: callers.headersOf('reader') },
      );
      const { placed } = message.result?.['structuredContent'] as { placed: string };
      await stream.until((views) => views.some((view) => view.lastOrder === placed));
    }

    it('run in a request of the reader', async () => {
      await open();

      await order();

      const seen = stream.events.map(({ reader, tool: { caller, client } }) => ({ reader, caller, client }));
      expect(seen).toEqual(seen.map(() => ({ reader: 'reader', caller: 'reader', client: 'reader-app/1.0' })));
    });

    it('have providers of their own', async () => {
      await open();

      await order();
      await order();

      const counters = stream.events.map(({ tool }) => tool.counter);
      expect(new Set(counters).size).toBe(stream.events.length);
    });

    it.each([
      ['a token', async () => callers.headersOf('reader')],
      ['a proof for one use', () => callers.singleUseHeadersOf('reader', 'http://localhost/live/catalog')],
    ])('are of a reader whom the auth of the server admits once per stream, by %s', async (_credentials, headers) => {
      const runFlow = jest.spyOn(server.instance.getScopes()[0], 'runFlow');
      await open('/live/catalog', await headers());

      await order();
      await order();

      const verified = runFlow.mock.calls
        .filter(([name]) => name === 'session:verify')
        .map(([, input]) => (input as { request: { path?: string } }).request.path)
        .filter((path) => path === '/live/catalog');
      runFlow.mockRestore();
      expect(new Set(stream.events.map(({ tool }) => tool.caller))).toEqual(new Set(['reader']));
      expect(verified).toHaveLength(1);
    });
  });
}
