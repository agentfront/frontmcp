/**
 * Server providers are one instance per server (2.0, #1706): `@FrontMcp({ providers })` is built once, before the
 * scopes, and every endpoint (the root, a standalone app, each app of `splitByApp`) uses it. `perEndpoint: true` keeps
 * one per endpoint, a shared provider that injects a scope's own token fails startup, and `@App({ providers })` refuses
 * `perEndpoint`. The lifecycle runs once: `onBootstrap()` before the scopes, `onReady()` after all of them, and
 * `onShutdown()` after every scope has stopped.
 */
import 'reflect-metadata';

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { MCP_20260728_META, PROTOCOL_2026_07_28 } from '@frontmcp/protocol';

import {
  App,
  Duty,
  FlowHooksOf,
  frontMcpMetadataSchema,
  LogLevel,
  Provider,
  ProviderScope,
  ScopeEntry,
  Tool,
  ToolContext,
  type FlowCtxOf,
  type FrontMcpConfigInput,
  type OnBootstrap,
  type OnReady,
  type OnShutdown,
} from '../../common';
import { PerEndpointProviderError, ServerProviderScopeTokenError } from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { Scope } from '../../scope/scope.instance';
import { createContainer } from '../create-container';

const phases: string[] = [];
let built = { pool: 0, endpointCache: 0 };

@Provider({ name: 'pool' })
class Pool implements OnBootstrap, OnReady, OnShutdown {
  readonly id = Math.random();
  constructor() {
    built.pool++;
  }
  onBootstrap() {
    phases.push('bootstrap:pool');
  }
  onReady() {
    phases.push('ready:pool');
  }
  onShutdown() {
    phases.push('shutdown:pool');
  }
}

const audited: string[] = [];
const ToolHook = FlowHooksOf('tools:call-tool');

/** A shared server provider with a hook: it runs on the one instance, for every endpoint's tools. */
@Provider({ name: 'auditor' })
class Auditor {
  readonly id = Math.random();

  @ToolHook.Will('execute')
  audit(ctx: FlowCtxOf<'tools:call-tool'>) {
    audited.push(`${String(ctx.state.tool?.name)}:${this.id}`);
  }
}

let sweeps = { built: 0, ready: 0 };

@Duty({ name: 'sweep', every: '1h', scope: 'machine' })
class SweepDuty implements OnReady {
  constructor() {
    sweeps.built++;
  }
  async run() {
    return undefined;
  }
  onReady() {
    sweeps.ready++;
  }
}

/** Kept per endpoint on purpose; it may inject the endpoint's own Scope. */
@Provider({ name: 'endpoint-cache', perEndpoint: true })
class EndpointCache {
  readonly id = Math.random();
  constructor(readonly scope: Scope) {
    built.endpointCache++;
  }
}

/** An app provider that depends on the shared pool, so its phases show where the pool's run. */
@Provider({ name: 'repo' })
class Repo implements OnBootstrap, OnReady, OnShutdown {
  constructor(readonly pool: Pool) {}
  onBootstrap() {
    phases.push('bootstrap:repo');
  }
  onReady() {
    phases.push('ready:repo');
  }
  onShutdown() {
    phases.push('shutdown:repo');
  }
}

@Tool({ name: 'orders_pool', inputSchema: {} })
class OrdersPoolTool extends ToolContext {
  async execute() {
    return { pool: this.get(Pool).id, cache: this.get(EndpointCache).id };
  }
}

@Tool({ name: 'ops_pool', inputSchema: {} })
class OpsPoolTool extends ToolContext {
  async execute() {
    return { pool: this.get(Pool).id, cache: this.get(EndpointCache).id };
  }
}

@App({ id: 'orders', name: 'Orders', providers: [Repo], tools: [OrdersPoolTool] })
class OrdersApp {}

@App({ id: 'ops', name: 'Ops', standalone: true, providers: [Repo], tools: [OpsPoolTool] })
class OpsApp {}

const quiet = { level: LogLevel.Off, enableConsole: false };

/** Call a tool over a stateless 2026-07-28 request on `path`, and answer its structured content. */
async function callOverFetch(
  handler: (request: Request) => Promise<Response>,
  path: string,
  name: string,
): Promise<{ pool: number; cache: number }> {
  const response = await handler(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL_2026_07_28,
        'mcp-method': 'tools/call',
        'mcp-name': name,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name,
          arguments: {},
          _meta: {
            [MCP_20260728_META.protocolVersion]: PROTOCOL_2026_07_28,
            [MCP_20260728_META.clientInfo]: { name: 'shared-providers-spec', version: '1.0.0' },
            [MCP_20260728_META.clientCapabilities]: {},
          },
        },
      }),
    }),
  );
  const body = (await response.json()) as { result?: { structuredContent?: { pool: number; cache: number } } };
  if (!body.result?.structuredContent) throw new Error(`no result from ${path}: ${JSON.stringify(body)}`);
  return body.result.structuredContent;
}

function config(overrides: Partial<FrontMcpConfigInput> = {}): FrontMcpConfigInput {
  return {
    info: { name: 'shared-providers', version: '1.0.0' },
    apps: [OrdersApp, OpsApp],
    providers: [Pool, EndpointCache],
    logging: quiet,
    ...overrides,
  };
}

async function start(overrides: Partial<FrontMcpConfigInput> = {}): Promise<FrontMcpInstance> {
  const instance = new FrontMcpInstance(frontMcpMetadataSchema.parse(config(overrides)));
  await instance.ready;
  return instance;
}

describe('server providers: one instance per server', () => {
  const started: FrontMcpInstance[] = [];
  let home: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    phases.length = 0;
    audited.length = 0;
    built = { pool: 0, endpointCache: 0 };
    sweeps = { built: 0, ready: 0 };
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-shared-providers-'));
    previousHome = process.env['FRONTMCP_HOME'];
    process.env['FRONTMCP_HOME'] = home;
  });

  afterEach(async () => {
    for (const instance of started.splice(0)) await instance.shutdown().catch(() => undefined);
    if (previousHome === undefined) delete process.env['FRONTMCP_HOME'];
    else process.env['FRONTMCP_HOME'] = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it.each([
    ['a standalone app', {}],
    ['splitByApp', { splitByApp: true }],
  ])('builds a server provider once and every endpoint uses it, with %s', async (_label, overrides) => {
    const instance = await start(overrides);
    started.push(instance);

    const scopes = instance.getScopes() as Scope[];
    expect(scopes.length).toBeGreaterThan(1);
    expect(built.pool).toBe(1);
    const pools = new Set(scopes.map((scope) => scope.providers.get(Pool)));
    expect(pools.size).toBe(1);
  });

  it('builds a perEndpoint provider once per endpoint, with that endpoint as its Scope', async () => {
    const instance = await start({ splitByApp: true });
    started.push(instance);

    const scopes = instance.getScopes() as Scope[];
    expect(built.endpointCache).toBe(scopes.length);
    for (const scope of scopes) expect(scope.providers.get(EndpointCache).scope).toBe(scope);
  });

  it('bootstraps it before the scopes, readies it once after them, and shuts it down after every scope', async () => {
    const instance = await start({ splitByApp: true });
    expect(phases).toEqual(['bootstrap:pool', 'bootstrap:repo', 'bootstrap:repo']);

    await instance.emitProvidersReady();
    await instance.emitProvidersReady();
    expect(phases.filter((phase) => phase.startsWith('ready:'))).toEqual(['ready:pool', 'ready:repo', 'ready:repo']);

    await instance.shutdown();
    expect(phases.filter((phase) => phase.startsWith('shutdown:'))).toEqual([
      'shutdown:repo',
      'shutdown:repo',
      'shutdown:pool',
    ]);
  });

  it('keeps a shared provider up when one scope is disposed, as a rebuild of that scope does', async () => {
    const instance = await start({ splitByApp: true });
    started.push(instance);
    await instance.emitProvidersReady();

    const [first, second] = instance.getScopes() as Scope[];
    await first.dispose();

    expect(phases).not.toContain('shutdown:pool');
    expect(second.providers.get(Pool)).toBeInstanceOf(Pool);
  });

  it('shuts the shared providers down after every scope settled when one fails to dispose, then throws', async () => {
    const instance = await start({ splitByApp: true });
    started.push(instance);
    const [first, second] = instance.getScopes() as Scope[];
    const refusal = new Error('first scope refused');
    jest.spyOn(first, 'dispose').mockRejectedValue(refusal);
    const secondDisposed = jest.spyOn(second, 'dispose');

    await expect(instance.disposeScopes()).rejects.toBe(refusal);

    expect(secondDisposed).toHaveBeenCalled();
    expect(phases).toContain('shutdown:pool');
  });

  it('serves the same instance to the tools of every endpoint of one server', async () => {
    // A fetch handler is never shut down: it serves every endpoint of one server
    const handler = await FrontMcpInstance.createFetchHandler(config({ providers: [Pool, EndpointCache, Auditor] }));
    {
      const root = await callOverFetch(handler, '/', 'orders_pool');
      const ops = await callOverFetch(handler, '/ops', 'ops_pool');

      expect(root.pool).toBe(ops.pool);
      expect(root.cache).not.toBe(ops.cache);
      expect(built.pool).toBe(1);
      // The shared provider's hook runs for both endpoints' tools, on its one instance
      expect(audited.map((entry) => entry.split(':')[0])).toEqual(['orders_pool', 'ops_pool']);
      expect(new Set(audited.map((entry) => entry.split(':')[1])).size).toBe(1);
    }
  });

  it('builds a @Duty server provider once, so it takes one lease for the server', async () => {
    const instance = await start({ splitByApp: true, providers: [Pool, SweepDuty] });
    started.push(instance);
    await instance.emitProvidersReady();

    expect(instance.getScopes().length).toBe(2);
    expect(sweeps).toEqual({ built: 1, ready: 1 });
  });

  it("shows a @Duty server provider on every endpoint's /readyz", async () => {
    const instance = await start({ splitByApp: true, providers: [Pool, SweepDuty] });
    started.push(instance);
    await instance.emitProvidersReady();

    const scopes = instance.getScopes() as Scope[];
    for (const scope of scopes) {
      expect(scope.healthProbes.map((probe) => probe.name)).toContain('duty:sweep');
      const readiness = await scope.healthService?.getReadyz();
      expect(readiness?.probes?.['duty:sweep']).toBeDefined();
    }
  });

  it('keeps a provider built per request in each endpoint, as before', async () => {
    @Provider({ name: 'per-request', scope: ProviderScope.CONTEXT })
    class PerRequest {
      constructor(readonly pool: Pool) {}
    }
    const instance = await start({ providers: [Pool, PerRequest] });
    started.push(instance);

    expect(built.pool).toBe(1);
    expect(() => (instance.getScopes()[0] as Scope).providers.get(PerRequest)).toThrow();
  });

  it('fails startup when a shared provider injects a scope token, naming the token and both fixes', async () => {
    @Provider({ name: 'scope-reader' })
    class ScopeReader {
      constructor(readonly scope: Scope) {}
    }
    const instance = new FrontMcpInstance(frontMcpMetadataSchema.parse(config({ providers: [ScopeReader] })));

    await expect(instance.ready).rejects.toThrow(ServerProviderScopeTokenError);
    await expect(instance.ready).rejects.toThrow(
      /"scope-reader" injects "Scope".*perEndpoint: true.*@App\(\{ providers \}\)/,
    );
  });

  it('fails startup when a shared provider injects a perEndpoint one', async () => {
    @Provider({ name: 'cache-reader' })
    class CacheReader {
      constructor(readonly cache: EndpointCache) {}
    }
    const instance = new FrontMcpInstance(
      frontMcpMetadataSchema.parse(config({ providers: [EndpointCache, CacheReader] })),
    );

    await expect(instance.ready).rejects.toThrow(/"cache-reader" injects "EndpointCache"/);
  });

  it('refuses perEndpoint on an app provider', async () => {
    @Provider({ name: 'app-cache', perEndpoint: true })
    class AppCache {}
    @App({ id: 'cached', name: 'Cached', providers: [AppCache] })
    class CachedApp {}
    const instance = new FrontMcpInstance(frontMcpMetadataSchema.parse(config({ apps: [CachedApp], providers: [] })));

    await expect(instance.ready).rejects.toThrow(PerEndpointProviderError);
    await expect(createContainer({ apps: [CachedApp] })).rejects.toThrow(PerEndpointProviderError);
  });

  it('splits a token declared twice by its last declaration, which replaces the first', async () => {
    const token = Symbol('replaced');
    const instance = await start({
      splitByApp: true,
      providers: [
        Pool,
        { provide: token, inject: () => [ScopeEntry] as const, useFactory: (scope: ScopeEntry) => ({ scope }) },
        { provide: token, useValue: { replaced: true } },
      ],
    });
    started.push(instance);

    for (const scope of instance.getScopes() as Scope[]) expect(scope.providers.get(token)).toEqual({ replaced: true });
  });

  it('shares a token whose later declaration is GLOBAL over an earlier per-request one', async () => {
    const token = Symbol('shared-override');
    const instance = await start({
      providers: [
        Pool,
        { provide: token, scope: ProviderScope.CONTEXT, useFactory: () => ({ perRequest: true }) },
        { provide: token, useValue: { shared: true } },
      ],
    });
    started.push(instance);

    expect((instance.getScopes()[0] as Scope).providers.get(token)).toEqual({ shared: true });
  });

  it('takes perEndpoint on an object provider too', async () => {
    const token = Symbol('endpoint-value');
    const instance = await start({
      splitByApp: true,
      providers: [Pool, { provide: token, perEndpoint: true, useFactory: () => ({ id: Math.random() }) }],
    });
    started.push(instance);

    const values = new Set((instance.getScopes() as Scope[]).map((scope) => scope.providers.get(token)));
    expect(values.size).toBe(instance.getScopes().length);
  });
});
