/**
 * The platform's bindings (a Worker's `env`) in work that every caller shares: they belong to the deployment, so a
 * computed value, a `global` credential, a server that a tool opens, a skill and the lists of a remote app find those of
 * the call or subscription that starts the work, in a context that is no request.
 */
import 'reflect-metadata';

import { runSharedWork, startSharedWork } from '@frontmcp/utils';

import { waitFor } from '../../__test-utils__/helpers/async.helpers';
import {
  App,
  Channel,
  ChannelContext,
  HttpRoute,
  HttpRouteContext,
  LogLevel,
  Provider,
  Resource,
  Skill,
  SkillContext,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
  type HttpRouteTopicSource,
} from '../../common';
import { FrontMcpContextStorage } from '../../context';
import { ownRequest } from '../../context/request-owner';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { McpClientService } from '../../remote-mcp/mcp-client.service';
import { type McpClientConnection } from '../../remote-mcp/mcp-client.types';
import { MaterializedResourceContext } from '../../resource/materialized/materialized-resource.context';
import { resourceStore } from '../../resource/materialized/resource-store';
import { connect } from '../connect';
import { type DirectMcpServer } from '../direct.types';

const EU = { REGION: 'eu' };
const storage = new FrontMcpContextStorage();
const bindings = (env: unknown = storage.getStore()?.platformEnv) => ({ env });
/** The caller of a tool, with the bindings it reads. */
const whoCalls = (env: unknown) => ({ caller: storage.getStore()?.authInfo.user?.sub, env });

/** The bindings each step of shared work found. */
const seen: Record<string, ReturnType<typeof bindings>> = {};
const later = () => new Promise((resolve) => setTimeout(resolve, 2));

async function produce(step: string) {
  await later();
  seen[step] = bindings();
}

const board = resourceStore({ onError: () => void (seen['onError'] = bindings()) }).key<number>('board', {
  produce: () => produce('failing producer').then(() => Promise.reject(new Error('no database'))),
});
const stock = resourceStore().key('stock', { produce: () => produce('producer').then(() => 1) });

@Resource({ name: 'stock', uri: 'desk://stock', from: stock })
class StockResource extends MaterializedResourceContext {}

@Provider({ name: 'feed' })
class Feed {
  constructor() {
    seen['constructor'] = bindings();
    setTimeout(() => (seen['timer'] = bindings()), 2);
  }

  async onReady() {
    await produce('onReady');
  }

  async onShutdown() {
    await produce('onShutdown');
  }
}

@Channel({ name: 'chat', source: { type: 'service', service: 'chat' } })
class ChatChannel extends ChannelContext {
  override async onConnect(): Promise<void> {
    await later();
    seen['onConnect'] = bindings(this.workerEnv);
    this.pushIncoming('hello');
  }

  async onEvent(payload: unknown) {
    seen['message'] = bindings(this.workerEnv);
    return { content: String(payload) };
  }
}

@App({ id: 'feeds', name: 'Feeds', providers: [Feed], channels: [ChatChannel] })
class FeedsApp {}

@Tool({ name: 'work', description: 'Starts shared work of each kind', inputSchema: {} })
class WorkTool extends ToolContext {
  async execute() {
    await resourceStore()
      .key('board', { produce: () => produce('producer').then(() => 1) })
      .get();
    board.markDirty();
    await board.get().catch(() => undefined);
    await this.authProviders.get('erp');
    await this.authProviders.refresh('erp');
    const feeds = await FrontMcpInstance.createDirect({
      info: { name: 'feeds', version: '1.0.0' },
      apps: [FeedsApp],
      channels: { enabled: true },
      logging: { level: LogLevel.Off },
    });
    await waitFor(() => 'message' in seen && 'timer' in seen, { interval: 2 });
    await feeds.dispose();
    return whoCalls(this.workerEnv);
  }
}

let isHandbookUp = false;

/** Its first load, when the server starts, fails; a reader has it loaded again. */
@Skill({ name: 'returns', description: 'How to take goods back', instructions: 'Ask for the receipt' })
class ReturnsSkill extends SkillContext {
  override async loadInstructions() {
    if (!isHandbookUp) throw new Error('the handbook is down');
    await later();
    seen['skill'] = bindings(this.workerEnv);
    return 'Ask for the receipt';
  }
}

@Tool({ name: 'where', description: 'Who asks, and where', inputSchema: {} })
class WhereTool extends ToolContext {
  async execute() {
    return whoCalls(this.workerEnv);
  }
}

/** The request each `order.paid` event was handled in, with the bindings its channel read. */
const handled: Array<{ caller?: string; env: unknown; requestId: string; traceId: string }> = [];

@Channel({ name: 'sales', source: { type: 'app-event', event: 'order.paid' } })
class SalesChannel extends ChannelContext {
  async onEvent() {
    const { requestId, traceContext } = this.context;
    handled.push({ ...whoCalls(this.workerEnv), requestId, traceId: traceContext.traceId });
    return { content: 'paid' };
  }
}

/** A source of the route's own, which notes what it is asked to follow a topic in, and to stop. */
const orders: HttpRouteTopicSource = {
  subscribe: () => {
    seen['subscribe'] = bindings();
    return () => void (seen['unsubscribe'] = bindings());
  },
};

@HttpRoute({ method: 'GET', path: '/orders', auth: 'public', sse: { store: orders, topics: ['orders'] } })
class LiveOrdersRoute extends HttpRouteContext {
  async handle() {
    return whoCalls(this.workerEnv);
  }
}

@App({
  id: 'desk',
  name: 'Desk',
  tools: [WorkTool, WhereTool],
  skills: [ReturnsSkill],
  resources: [StockResource],
  channels: [SalesChannel],
  routes: [LiveOrdersRoute],
})
class DeskApp {}

const DESK: FrontMcpConfigInput = {
  info: { name: 'desk', version: '1.0.0' },
  apps: [DeskApp],
  channels: { enabled: true },
  logging: { level: LogLevel.Off },
};

const credential = (step: string) => () => produce(step).then(() => ({ type: 'bearer' as const, token: 'erp-token' }));

const WITH_CREDENTIALS = {
  ...DESK,
  authProvidersVault: {
    source: { get: () => produce('source').then(() => null) },
    providers: [
      {
        name: 'erp',
        scope: 'global',
        loading: 'lazy',
        refreshableByCaller: true,
        factory: credential('factory'),
        refresh: credential('refresh'),
      },
    ],
  },
} as FrontMcpConfigInput;

describe('platform bindings in shared work', () => {
  let server: DirectMcpServer;

  beforeEach(async () => {
    for (const step of Object.keys(seen)) delete seen[step];
    handled.length = 0;
    isHandbookUp = false;
    server = await FrontMcpInstance.createDirect(WITH_CREDENTIALS);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await server.dispose();
  });

  const STEPS = [
    ...['producer', 'failing producer', 'onError', 'source', 'factory', 'refresh'],
    ...['constructor', 'timer', 'onReady', 'onConnect', 'message', 'onShutdown'],
  ];
  const everyStep = (found: ReturnType<typeof bindings>) => Object.fromEntries(STEPS.map((step) => [step, found]));

  it.each([
    ['are those of the call that starts it', EU],
    ['are not there when the call has none', undefined],
  ])('%s', async (_what, workerEnv) => {
    const result = await server.callTool('work', {}, { authContext: { user: { sub: 'ada' } }, workerEnv });

    expect(result.structuredContent).toEqual({ caller: 'ada', env: workerEnv });
    expect(seen).toEqual(everyStep({ env: workerEnv }));
  });

  it('are those of the reader who has a skill loaded again after its load at startup failed', async () => {
    isHandbookUp = true;
    await server.readResource('skill://returns/SKILL.md', { authContext: { user: { sub: 'ada' } }, workerEnv: EU });

    expect(seen).toEqual({ skill: { env: EU } });
  });

  it('are those of the caller who has the lists of a remote app read first', async () => {
    jest.spyOn(McpClientService.prototype, 'connect').mockResolvedValue({ status: 'connected' } as McpClientConnection);
    jest.spyOn(McpClientService.prototype, 'discoverCapabilities').mockImplementation(async () => {
      await produce('lists');
      return { tools: [], resources: [], resourceTemplates: [], prompts: [], fetchedAt: new Date() };
    });
    const gateway = await FrontMcpInstance.createDirect({
      info: { name: 'gateway', version: '1.0.0' },
      apps: [App.remote('http://localhost:65530/mcp', { name: 'warehouse' })],
      logging: { level: LogLevel.Off },
    });
    delete seen['lists'];

    await gateway.listTools({ authContext: { user: { sub: 'ada' } }, workerEnv: EU });
    await gateway.dispose();

    expect(seen).toEqual({ lists: { env: EU } });
  });

  it('are those of the client whose subscription starts it', async () => {
    const client = await connect(DESK, { session: { user: { sub: 'ada' } }, workerEnv: EU });
    try {
      await client.subscribeResource('desk://stock');
      await waitFor(() => 'producer' in seen, { interval: 5 });
    } finally {
      await client.close();
    }

    expect(seen).toEqual({ producer: { env: EU } });
  });

  it("are there when a live route's own source is asked to follow a topic, and to stop", async () => {
    const handler = await FrontMcpInstance.createFetchHandler(DESK);

    const response = await handler(new Request('http://localhost/orders'), undefined, EU);
    await response.body?.cancel();

    expect(seen).toEqual({ subscribe: { env: EU }, unsubscribe: { env: EU } });
  });

  describe('of a request', () => {
    const authInfo = { user: { sub: 'ada', iss: 'https://idp.example' } };
    const metadata = { customHeaders: { 'x-frontmcp-desk': 'returns' }, clientIp: '192.0.2.7', userAgent: 'desk/1.0' };
    const inRequest = <R>(platformEnv: unknown, fn: () => R) =>
      storage.run({ sessionId: 'ada-session', scopeId: 'desk', authInfo, metadata, platformEnv }, fn);

    it('come in a context that holds nothing else of it', async () => {
      const work = async () => {
        await later();
        return storage.getStore();
      };
      const [request, shared, nested] = await inRequest(EU, async () => {
        storage.getStore()?.setContextToken('desk', 'returns');
        return [storage.getStore(), await runSharedWork(work), await startSharedWork(() => startSharedWork(work))];
      });

      for (const context of [shared, nested]) {
        expect(context?.platformEnv).toBe(EU);
        expect(context?.sessionId).toMatch(/^anon:/);
        expect(context?.authInfo).toEqual({});
        expect(context?.metadata).toEqual({ customHeaders: {} });
        expect(context?.getContextTokens()).toEqual(new Map());
        expect(context?.requestId).not.toBe(request?.requestId);
        expect(context?.traceContext.traceId).not.toBe(request?.traceContext.traceId);
      }
      expect(await inRequest(undefined, () => runSharedWork(work))).toBeUndefined();
    });

    it('reach the flows that shared work runs, but not a direct call, which brings its own', async () => {
      const callAs = (sub: string, workerEnv?: typeof EU) =>
        server.callTool('where', {}, { authContext: { user: { sub } }, workerEnv });
      const runFlowAs = (sub: string) =>
        server.scope.runFlowForOutput('tools:call-tool', {
          request: { method: 'tools/call', params: { name: 'where', arguments: {} } },
          ctx: { authInfo: { user: { sub } } },
        });

      const results = await inRequest(EU, () =>
        runSharedWork(() =>
          Promise.all([callAs('billing'), callAs('shipping', { REGION: 'us' }), runFlowAs('returns')]),
        ),
      );

      expect(results.map((result) => result.structuredContent)).toEqual([
        { caller: 'billing', env: undefined },
        { caller: 'shipping', env: { REGION: 'us' } },
        { caller: 'returns', env: EU },
      ]);
    });

    it('reach the requests made in shared work, which name nobody and each have a trace of their own', async () => {
      const contexts = await inRequest(EU, () =>
        runSharedWork(() => [1, 2].map(() => ownRequest(server.scope, {}).run(() => storage.getStore()))),
      );
      await inRequest(EU, () =>
        runSharedWork(() => {
          for (const order of ['o-1', 'o-2']) server.scope.channelEventBus?.emit('order.paid', { order });
        }),
      );
      await waitFor(() => handled.length === 2, { interval: 5 });

      expect(contexts.map((context) => context?.platformEnv)).toEqual([EU, EU]);
      expect(new Set(contexts.map((context) => context?.traceContext.traceId)).size).toBe(2);
      expect(handled.map(({ caller, env }) => ({ caller, env }))).toEqual([{ env: EU }, { env: EU }]);
      expect(new Set(handled.map(({ requestId }) => requestId)).size).toBe(2);
      expect(new Set(handled.map(({ traceId }) => traceId)).size).toBe(2);
    });
  });
});
