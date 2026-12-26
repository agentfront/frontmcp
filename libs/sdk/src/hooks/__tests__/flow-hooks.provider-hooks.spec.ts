/**
 * Hooks declared on providers run like the hooks of an app's GLOBAL providers (#678):
 * - a server-level provider (`@FrontMcp({ providers })`) hooks every app's entries;
 * - a CONTEXT-scoped provider's hook runs on the instance built for the request, the same instance
 *   the request's tools resolve;
 * - the providers a plugin derives from its options (`dynamicProviders()`, `init({ providers })`) hook
 *   like the providers it declares.
 */
import 'reflect-metadata';

import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import {
  App,
  DynamicPlugin,
  FRONTMCP_CONTEXT,
  LogLevel,
  Plugin,
  Provider,
  ProviderScope,
  ScopeEntry,
  Tool,
  ToolContext,
  ToolHook,
  type FlowCtxOf,
  type ProviderType,
  type ToolEntry,
} from '../../index';

const runs: string[] = [];

@Provider({ name: 'server-audit' })
class ServerAudit {
  @ToolHook.Will('execute')
  beforeExecute(ctx: FlowCtxOf<'tools:call-tool'>) {
    runs.push(`server:${ctx.state.tool?.name}`);
  }
}

let built = 0;

@Provider({ name: 'request-trace', scope: ProviderScope.CONTEXT })
class RequestTrace {
  readonly id = ++built;
  readonly seen: string[] = [];

  @ToolHook.Will('execute')
  beforeExecute(ctx: FlowCtxOf<'tools:call-tool'>) {
    this.seen.push(`will:${ctx.state.tool?.name}`);
    runs.push(`context:${this.id}:${ctx.state.tool?.name}`);
  }
}

@Provider({ name: 'option-trace', scope: ProviderScope.CONTEXT })
class OptionTrace {
  @ToolHook.Will('execute')
  beforeExecute(ctx: FlowCtxOf<'tools:call-tool'>) {
    runs.push(`option-context:${ctx.state.tool?.name}`);
  }
}

@Provider({ name: 'option-audit' })
class OptionAudit {
  @ToolHook.Will('execute')
  beforeExecute(ctx: FlowCtxOf<'tools:call-tool'>) {
    runs.push(`option-global:${ctx.state.tool?.name}`);
  }
}

interface TracingOptions {
  label: string;
}

@Plugin({ name: 'option-tracing' })
class OptionTracingPlugin extends DynamicPlugin<TracingOptions> {
  readonly options: TracingOptions;

  constructor(options: TracingOptions) {
    super();
    this.options = options;
  }

  static override dynamicProviders(): ProviderType[] {
    return [OptionTrace];
  }
}

@Tool({ name: 'traced', inputSchema: {} })
class TracedTool extends ToolContext {
  async execute() {
    const trace = this.get(RequestTrace);
    return { id: trace.id, seen: [...trace.seen] };
  }
}

@Tool({ name: 'plain', inputSchema: {} })
class PlainTool extends ToolContext {
  async execute() {
    return { ok: true };
  }
}

@App({
  id: 'traced',
  name: 'Traced',
  providers: [RequestTrace],
  plugins: [OptionTracingPlugin.init({ label: 'traced', providers: [OptionAudit] })],
  tools: [TracedTool],
})
class TracedApp {}

@App({ id: 'plain', name: 'Plain', tools: [PlainTool] })
class PlainApp {}

const CALLER = { authContext: { sessionId: 'session-provider-hooks', user: { sub: 'alice' } } };

describe('hooks declared on providers', () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'provider-hooks', version: '1.0.0' },
      apps: [TracedApp, PlainApp],
      providers: [ServerAudit],
      logging: { level: LogLevel.Off },
    });
  });

  afterAll(async () => {
    await server.dispose();
  });

  beforeEach(() => {
    runs.length = 0;
  });

  it('run for every app when the provider is declared on the server', async () => {
    await server.callTool('traced', {}, CALLER);
    await server.callTool('plain', {}, CALLER);

    expect(runs.filter((run) => run.startsWith('server:'))).toEqual(['server:traced', 'server:plain']);
  });

  it('run a CONTEXT-scoped provider hook on the instance the request resolves', async () => {
    const result = await server.callTool('traced', {}, { authContext: { sessionId: 'session-a', user: { sub: 'a' } } });
    const { id, seen } = result.structuredContent as { id: number; seen: string[] };

    expect(seen).toEqual(['will:traced']);
    expect(runs.filter((run) => run.startsWith('context:'))).toEqual([`context:${id}:traced`]);
  });

  it('run a CONTEXT-scoped provider hook only for its own app', async () => {
    await server.callTool('plain', {}, CALLER);

    expect(runs.filter((run) => run.startsWith('context:'))).toEqual([]);
  });

  it('run the hooks of the providers a plugin derives from its options, for its own app only', async () => {
    await server.callTool('traced', {}, CALLER);
    await server.callTool('plain', {}, CALLER);

    expect(runs.filter((run) => run.startsWith('option-')).sort()).toEqual([
      'option-context:traced',
      'option-global:traced',
    ]);
  });

  it('run a CONTEXT-scoped provider hook on the instance of each session', async () => {
    const first = await server.callTool('traced', {}, { authContext: { sessionId: 'session-b', user: { sub: 'b' } } });
    const second = await server.callTool('traced', {}, { authContext: { sessionId: 'session-c', user: { sub: 'c' } } });

    const [a, b] = [first, second].map((r) => r.structuredContent as { id: number; seen: string[] });
    expect(a.id).not.toBe(b.id);
    expect(a.seen).toEqual(['will:traced']);
    expect(b.seen).toEqual(['will:traced']);
  });
});

describe('a hook of a provider that is given on under its base class', () => {
  class Bill {
    @ToolHook.Did('execute')
    count(ctx: FlowCtxOf<'tools:call-tool'>) {
      runs.push(`bill:${ctx.state.tool?.name}`);
    }
  }
  class Meter extends Bill {}

  it.each([
    [ProviderScope.GLOBAL, ProviderScope.GLOBAL],
    [ProviderScope.CONTEXT, ProviderScope.CONTEXT],
    [ProviderScope.GLOBAL, ProviderScope.CONTEXT],
  ])('runs once per call (%s, given on as %s)', async (scope, scopeOfBill) => {
    const useFactory = (meter: Meter) => meter;
    const providers = [
      { provide: Meter, name: 'meter', useClass: Meter, scope },
      { provide: Bill, name: 'bill', inject: () => [Meter] as const, useFactory, scope: scopeOfBill },
    ];
    @App({ id: 'billed', name: 'Billed', providers, tools: [PlainTool] })
    class BilledApp {}
    const server = await FrontMcpInstance.createDirect({
      info: { name: 'provider-hooks', version: '1.0.0' },
      apps: [BilledApp],
      logging: { level: LogLevel.Off },
    });
    runs.length = 0;

    await server.callTool('plain', {}, CALLER);

    expect(runs).toEqual(['bill:plain']);
    await server.dispose();
  });
});

describe('the hooks of a provider, when a hook switches the tool', () => {
  type Ctx = FlowCtxOf<'tools:call-tool'>;

  /** What a call of `plain` runs, which a hook switches to the tool of another app. */
  async function runsOfSwitchedCall(providers: { ofPlain?: ProviderType[]; ofOther?: ProviderType[] }) {
    @Tool({ name: 'other', inputSchema: {} })
    class OtherTool extends PlainTool {}

    @Plugin({ name: 'switcher' })
    class SwitcherPlugin {
      @ToolHook.Did('findTool')
      switchTool(ctx: Ctx) {
        const { tools } = ctx.get(ScopeEntry);
        const other = tools.getTools(true).find((tool: ToolEntry) => tool.name === 'other');
        if (other) ctx.state.set('tool', other);
      }

      @ToolHook.Around('useToolHooks', { appliesTo: 'all-apps', priority: -1 })
      async twice(_ctx: Ctx, next: () => Promise<void>) {
        await next();
        await next();
      }
    }

    @App({ id: 'plain', name: 'Plain', tools: [PlainTool], plugins: [SwitcherPlugin], providers: providers.ofPlain })
    class SwitchedApp {}
    @App({ id: 'other', name: 'Other', tools: [OtherTool], providers: providers.ofOther })
    class OtherApp {}
    const server = await FrontMcpInstance.createDirect({
      info: { name: 'provider-hooks', version: '1.0.0' },
      apps: [SwitchedApp, OtherApp],
      logging: { level: LogLevel.Off },
    });
    runs.length = 0;
    await server.callTool('plain', {}, CALLER);
    await server.dispose();
    return [...runs];
  }

  it('run a hook once that the class declares again for every app', async () => {
    class Meter {
      @ToolHook.Did('execute')
      count() {
        runs.push('count');
      }
    }
    @Provider({ name: 'wide-meter' })
    class WideMeter extends Meter {
      @ToolHook.Did('execute', { appliesTo: 'all-apps' })
      override count() {
        super.count();
      }
    }

    await expect(runsOfSwitchedCall({ ofOther: [WideMeter] })).resolves.toEqual(['count']);
  });

  it.each([
    ['findTool', 'Did'],
    ['useToolHooks', 'Will'],
    ['useToolHooks', 'Around'],
  ] as const)('run one once that switches the tool itself (%s, %s)', async (stage, type) => {
    const at = (options: { appliesTo?: 'all-apps' } = {}) => ToolHook[type](stage, options) as MethodDecorator;
    class Route {
      @at()
      async route(ctx: Ctx, next?: () => Promise<void>) {
        runs.push(`route:${ctx.state.tool?.name}`);
        const { tools } = ctx.get(ScopeEntry);
        const other = tools.getTools(true).find((tool: ToolEntry) => tool.name === 'other');
        if (other) ctx.state.set('tool', other);
        await next?.();
      }
    }
    @Plugin({ name: 'wide-route' })
    class WideRoute extends Route {
      @at({ appliesTo: 'all-apps' })
      override async route(ctx: Ctx, next?: () => Promise<void>) {
        await super.route(ctx, next);
      }
    }
    @Tool({ name: 'other', inputSchema: {} })
    class OtherTool extends PlainTool {}
    @App({ id: 'plain', name: 'Plain', tools: [PlainTool], plugins: [WideRoute] })
    class PlainApp {}
    @App({ id: 'other', name: 'Other', tools: [OtherTool] })
    class OtherApp {}
    const server = await FrontMcpInstance.createDirect({
      info: { name: 'provider-hooks', version: '1.0.0' },
      apps: [PlainApp, OtherApp],
      logging: { level: LogLevel.Off },
    });
    runs.length = 0;
    await server.callTool('plain', {}, CALLER);
    await server.dispose();

    expect(runs).toEqual(['route:plain']);
  });

  it('run one when the stage runs again, once the one that stood in for it left with the first tool', async () => {
    class Trace {
      @ToolHook.Around('useToolHooks')
      async wrap(ctx: Ctx, next: () => Promise<void>) {
        runs.push('wrap');
        await next();
      }
    }
    @Provider({ name: 'wide-trace' })
    class WideTrace extends Trace {
      @ToolHook.Around('useToolHooks', { appliesTo: 'all-apps' })
      override async wrap(ctx: Ctx, next: () => Promise<void>) {
        await super.wrap(ctx, next);
      }
    }

    await expect(runsOfSwitchedCall({ ofPlain: [WideTrace] })).resolves.toEqual(['wrap', 'wrap']);
  });

  it('run on one instance, of a provider built from the request', async () => {
    class RequestInfo {}
    const requestInfo: ProviderType = {
      name: 'request-info',
      provide: RequestInfo,
      scope: ProviderScope.CONTEXT,
      inject: () => [FRONTMCP_CONTEXT] as const,
      useFactory: () => new RequestInfo(),
    };

    let timers = 0;
    @Provider({ name: 'timer', scope: ProviderScope.CONTEXT })
    class Timer {
      readonly id = ++timers;

      constructor(readonly request: RequestInfo) {}

      @ToolHook.Will('findTool', { appliesTo: 'all-apps' })
      start() {
        runs.push(`start:${this.id}`);
      }

      @ToolHook.Did('execute')
      stop() {
        runs.push(`stop:${this.id}`);
      }
    }

    const [start, stop] = await runsOfSwitchedCall({ ofOther: [requestInfo, Timer] });
    expect(stop).toBe(start.replace('start', 'stop'));
  });
});
