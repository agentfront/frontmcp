/** A call to a lazy app's entry imports and initializes the app once, then runs through the normal flow. */
import 'reflect-metadata';

import { createGuardManager } from '@frontmcp/guard';
import { z } from '@frontmcp/lazy-zod';

import { useMidRateLimitWindow } from '../../__test-utils__/helpers/rate-limit-window.helpers';
import {
  App,
  FlowHooksOf,
  LogLevel,
  Plugin,
  Prompt,
  PromptContext,
  Provider,
  Resource,
  ResourceContext,
  Skill,
  Tool,
  ToolContext,
  type EnabledSource,
  type FlowCtxOf,
  type FrontMcpConfigInput,
} from '../../common';
import type { DirectClient } from '../../direct/client.types';
import { connect } from '../../direct/connect';
import { buildManifest } from '../../manifest/build-manifest';
import type { ServerManifest } from '../../manifest/server-manifest.schema';
import {
  BillingApp,
  billingAudit,
  BillingAuditPlugin,
  billingEntries,
  billingImport,
  billingLifecycle,
  capturedLogs,
  lazyServer,
} from './lazy-app.fixtures';

// The real guard manager, counted: a scope must set up one, however many lazy apps load at once
jest.mock('@frontmcp/guard', () => {
  const actual = jest.requireActual<typeof import('@frontmcp/guard')>('@frontmcp/guard');
  return { ...actual, createGuardManager: jest.fn(actual.createGuardManager) };
});

let manifest: ServerManifest;

beforeAll(async () => {
  manifest = await buildManifest(lazyServer(billingImport()));
});

function textOf(result: unknown): string {
  return JSON.stringify(result);
}

/** An `enabled` source a test turns on and off. */
function switchSource(initial: boolean): EnabledSource & { set(value: boolean): void } {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next: boolean) {
      value = next;
      for (const listener of listeners) listener();
    },
    remedy: { say: 'Turn on billing in the settings.' },
  };
}

describe('calls to a lazy app', () => {
  const clients: DirectClient[] = [];
  const open = async (lazy: () => Promise<unknown>, extra: Partial<FrontMcpConfigInput> = {}, app = {}) => {
    const client = await connect(lazyServer(lazy, { manifest, ...extra }, app));
    clients.push(client);
    return client;
  };

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()));
    billingAudit.length = 0;
    billingLifecycle.length = 0;
    capturedLogs.length = 0;
  });

  it('imports and initializes the app on the first call, and runs the call with its plugin hooks', async () => {
    const lazy = billingImport();
    const client = await open(lazy);
    await client.listTools();
    expect(lazy).not.toHaveBeenCalled();

    const result = await client.callTool('charge', { customer: 'acme', cents: 250 });

    expect(lazy).toHaveBeenCalledTimes(1);
    expect(result).toEqual(expect.objectContaining({ structuredContent: { receipt: 'R-acme', cents: 250 } }));
    expect(result).not.toHaveProperty('isError', true);
    expect(billingAudit).toEqual(['call']);
    expect(billingLifecycle).toEqual(['ready']);
  });

  it('runs the authorization stages on the loaded tool, not on its placeholder', async () => {
    const authorized: string[] = [];

    @Plugin({ name: 'authorization-probe' })
    class AuthorizationProbePlugin {
      @(FlowHooksOf('tools:call-tool').Will('checkToolAuthorization'))
      probe(ctx: FlowCtxOf<'tools:call-tool'>) {
        authorized.push((ctx.state.tool?.record.provide as { name?: string } | undefined)?.name ?? 'none');
      }
    }

    const client = await open(billingImport(), { plugins: [AuthorizationProbePlugin] });
    await client.callTool('charge', { customer: 'acme', cents: 1 });

    expect(authorized).toEqual(['ChargeTool']);
  });

  it("fits the loaded tool's answer to the answer budget", async () => {
    const client = await open(billingImport(), { output: { budget: { maxBytes: 2_000 } } });

    const result = await client.callTool('ledger', { count: 200 });

    expect(textOf(result)).toMatch(/shortened to fit its 2000-byte budget/);
  });

  it('imports the app once for concurrent first calls', async () => {
    const lazy = billingImport();
    const client = await open(lazy);

    const results = await Promise.all(
      Array.from({ length: 5 }, (_, index) => client.callTool('charge', { customer: `c${index}`, cents: index })),
    );

    expect(lazy).toHaveBeenCalledTimes(1);
    expect(results.map((result) => textOf(result))).toEqual(
      Array.from({ length: 5 }, (_, index) => expect.stringContaining(`R-c${index}`)),
    );
    expect(billingAudit).toHaveLength(5);
  });

  it("imports the app for another app's this.callTool(), and runs that call with the app's hooks", async () => {
    @Tool({ name: 'relay', description: 'Charge through billing', inputSchema: {} })
    class RelayTool extends ToolContext {
      async execute() {
        return this.callTool('charge', { customer: 'relay', cents: 5 });
      }
    }

    @App({ id: 'core', name: 'Core', tools: [RelayTool] })
    class RelayCoreApp {}

    const lazy = billingImport();
    const client = await open(lazy, { apps: [RelayCoreApp, { id: 'billing', name: 'Billing', lazy }] });

    const result = await client.callTool('relay', {});

    expect(textOf(result)).toContain('R-relay');
    expect(billingAudit).toEqual(['call']);
    expect(lazy).toHaveBeenCalledTimes(1);
  });

  it('resolves an alias of a lazy tool to the loaded tool', async () => {
    const lazy = billingImport();
    const client = await open(lazy);

    const result = await client.callTool('billing.charge', { customer: 'acme', cents: 1 });

    expect(textOf(result)).toContain('R-acme');
    expect(lazy).toHaveBeenCalledTimes(1);
  });

  it("validates the answer against the loaded tool's output schema", async () => {
    const client = await open(billingImport());

    const result = await client.callTool('balance', {});

    expect(result).toEqual(expect.objectContaining({ isError: true }));
  });

  it('reads a lazy resource and a lazy resource template, and gets a lazy prompt', async () => {
    const lazy = billingImport();
    const client = await open(lazy);

    const plans = await client.readResource('billing://plans');
    const invoice = await client.readResource('billing://invoices/42');
    const prompt = await client.getPrompt('dunning', { customer: 'acme' });

    expect(plans.contents[0]).toEqual(expect.objectContaining({ text: '["free","pro"]' }));
    expect(invoice.contents[0]).toEqual(expect.objectContaining({ text: '{"id":"42"}' }));
    expect(textOf(prompt.messages)).toContain('Remind acme');
    expect(lazy).toHaveBeenCalledTimes(1);
  });

  it('refuses an entry the manifest lists as off with FEATURE_OFF, without importing the app', async () => {
    const lazy = billingImport();
    const client = await open(lazy);

    const result = await client.callTool('invoice_export', {});

    expect(textOf(result)).toContain('FEATURE_OFF');
    expect(lazy).not.toHaveBeenCalled();
  });

  it('never imports an app whose enabled is false, and refuses its entries with FEATURE_OFF', async () => {
    const lazy = billingImport();
    const client = await open(lazy, {}, { enabled: false });

    const tools = await client.listTools();
    const result = await client.callTool('charge', { customer: 'acme', cents: 1 });

    expect(textOf(tools)).not.toContain('charge');
    expect(textOf(result)).toContain('FEATURE_OFF');
    await expect(client.readResource('billing://plans')).rejects.toThrow(/turned off/);
    expect(lazy).not.toHaveBeenCalled();
  });

  it('follows an enabled source: off, never imported; on, imported; off again, hidden and refused', async () => {
    const lazy = billingImport();
    const feature = switchSource(false);
    const client = await open(lazy, {}, { enabled: feature });

    expect(textOf(await client.listTools())).not.toContain('charge');
    const refused = await client.callTool('charge', { customer: 'acme', cents: 1 });
    expect(textOf(refused)).toContain('Turn on billing in the settings.');
    expect(lazy).not.toHaveBeenCalled();

    feature.set(true);
    expect(textOf(await client.listTools())).toContain('charge');
    expect(textOf(await client.callTool('charge', { customer: 'acme', cents: 1 }))).toContain('R-acme');
    expect(lazy).toHaveBeenCalledTimes(1);

    feature.set(false);
    expect(textOf(await client.listTools())).not.toContain('charge');
    expect(textOf(await client.callTool('charge', { customer: 'acme', cents: 1 }))).toContain('FEATURE_OFF');
  });

  it("follows the server's enabled for a lazy app's entries, by name, without importing the app while it is off", async () => {
    const lazy = billingImport();
    const feature = switchSource(false);
    const client = await open(lazy, { enabled: (entry) => (entry.name === 'charge' ? feature : undefined) });

    expect(textOf(await client.listTools())).not.toContain('"charge"');
    expect(textOf(await client.callTool('charge', { customer: 'acme', cents: 1 }))).toContain(
      'Turn on billing in the settings.',
    );
    expect(lazy).not.toHaveBeenCalled();

    feature.set(true);
    expect(textOf(await client.listTools())).toContain('"charge"');
    expect(textOf(await client.callTool('charge', { customer: 'acme', cents: 1 }))).toContain('R-acme');
    expect(lazy).toHaveBeenCalledTimes(1);

    feature.set(false);
    expect(textOf(await client.listTools())).not.toContain('"charge"');
    expect(textOf(await client.callTool('charge', { customer: 'acme', cents: 1 }))).toContain('FEATURE_OFF');
  });

  it('answers a failed import with a typed error and a remedy, and imports again on the next call', async () => {
    const lazy = jest
      .fn<Promise<unknown>, []>()
      .mockRejectedValueOnce(new Error('Cannot find module ./billing.app'))
      .mockResolvedValue({ BillingApp });
    const client = await open(lazy);

    const failed = await client.callTool('charge', { customer: 'acme', cents: 1 });
    const pinged = await client.callTool('ping', {});
    const retried = await client.callTool('charge', { customer: 'acme', cents: 1 });

    expect(failed).toEqual(expect.objectContaining({ isError: true }));
    expect(textOf(failed)).toContain('LAZY_APP_LOAD_FAILED');
    expect(textOf(failed)).toMatch(/App \\"Billing\\" could not be loaded/);
    expect(textOf(failed)).toContain('remedy');
    expect(textOf(failed)).not.toContain('Cannot find module');
    expect(textOf(pinged)).toContain('pong');
    expect(textOf(retried)).toContain('R-acme');
    expect(lazy).toHaveBeenCalledTimes(2);
    expect(capturedLogs.map(({ message }) => message)).toContainEqual(
      expect.stringContaining('Cannot find module ./billing.app'),
    );
  });

  it('does not import again after an app failed part-way through initializing, and says to restart', async () => {
    @Skill({ name: 'refunds', description: 'How to refund', instructions: 'Refund within 30 days.' })
    class RefundsSkill {}

    @App({
      id: 'billing',
      name: 'Billing',
      plugins: [BillingAuditPlugin],
      skills: [RefundsSkill],
      tools: [billingEntries.ChargeTool],
    })
    class SkilledBillingApp {}

    const lazy = billingImport({ SkilledBillingApp });
    const client = await open(lazy);

    const first = await client.callTool('charge', { customer: 'acme', cents: 1 });
    const second = await client.callTool('charge', { customer: 'acme', cents: 1 });

    expect(textOf(first)).toContain('restart the server');
    expect(textOf(second)).toContain('LAZY_APP_LOAD_FAILED');
    expect(lazy).toHaveBeenCalledTimes(1);
    expect(capturedLogs.map(({ message }) => message)).toContainEqual(
      expect.stringMatching(/App "billing" could not be loaded \(restart the server.*cannot be lazy: it has skills/),
    );
  });

  it('retries a failure after the app registered hooks, with its hooks and providers undone', async () => {
    const lifecycle: string[] = [];
    let refusals = 1;

    @Provider({ name: 'flaky-connection' })
    class FlakyConnection {
      constructor() {
        if (refusals-- > 0) throw new Error('connection refused');
      }
    }

    @Plugin({ name: 'flaky', providers: [FlakyConnection] })
    class FlakyPlugin {}

    @Provider({ name: 'ledger-connection' })
    class LedgerConnection {
      onBootstrap() {
        lifecycle.push('bootstrap');
      }
      onShutdown() {
        lifecycle.push('shutdown');
      }
    }

    @Tool({ name: 'charge', description: 'Charge a customer', inputSchema: { customer: z.string() } })
    class GuardedChargeTool extends ToolContext {
      @(FlowHooksOf('tools:call-tool').Will('execute'))
      static guard() {
        billingAudit.push('class hook');
      }

      async execute({ customer }: { customer: string }) {
        return `R-${customer}`;
      }
    }

    @App({
      id: 'billing',
      name: 'Billing',
      providers: [LedgerConnection],
      tools: [GuardedChargeTool],
      plugins: [BillingAuditPlugin, FlakyPlugin],
    })
    class FlakyBillingApp {}

    const lazy = billingImport({ FlakyBillingApp });
    const client = await open(lazy);

    const failed = await client.callTool('charge', { customer: 'acme', cents: 1 });
    const retried = await client.callTool('charge', { customer: 'acme', cents: 1 });

    expect(textOf(failed)).toContain('Call it again');
    expect(textOf(retried)).toContain('R-acme');
    expect(lazy).toHaveBeenCalledTimes(2);
    expect(billingAudit.sort()).toEqual(['call', 'class hook']);
    expect(lifecycle).toEqual(['bootstrap', 'shutdown', 'bootstrap']);
  });

  it('leaves none of the hooks of an app it refused registered', async () => {
    const listed: string[] = [];

    @Plugin({ name: 'list-filter' })
    class ListFilterPlugin {
      @(FlowHooksOf('tools:list-tools').Did('resolveConflicts'))
      filter() {
        listed.push('filtered');
      }

      @(FlowHooksOf('tools:call-tool').Will('parseInput'))
      parse() {
        listed.push('parsed');
      }
    }

    @App({ id: 'billing', name: 'Billing', plugins: [ListFilterPlugin], tools: [billingEntries.ChargeTool] })
    class ListFilteringBillingApp {}

    const lazy = billingImport({ ListFilteringBillingApp });
    const client = await open(lazy);

    const refused = await client.callTool('charge', { customer: 'acme', cents: 1 });
    listed.length = 0;
    await client.listTools();
    const again = await client.callTool('charge', { customer: 'acme', cents: 1 });

    expect(textOf(refused)).toContain('restart the server');
    expect(textOf(again)).toContain('LAZY_APP_LOAD_FAILED');
    expect(listed).toEqual([]);
    expect(lazy).toHaveBeenCalledTimes(1);
    expect(capturedLogs.map(({ message }) => message)).toContainEqual(
      expect.stringMatching(/cannot be lazy: the hook list-filter\.filter is on tools:list-tools/),
    );
  });

  it('refuses an app with a plugin for the whole server before it builds the plugin', async () => {
    const built = jest.fn();

    @Plugin({ name: 'server-audit', scope: 'server', oncePerServer: 'it patches fetch' })
    class ServerAuditPlugin {
      constructor() {
        built();
      }

      @(FlowHooksOf('tools:call-tool').Will('parseInput'))
      audit() {
        built();
      }
    }
    @Plugin({ name: 'audits', plugins: [ServerAuditPlugin] })
    class AuditsPlugin {}

    @App({ id: 'billing', name: 'Billing', plugins: [AuditsPlugin], tools: [billingEntries.ChargeTool] })
    class AuditedBillingApp {}

    const lazy = billingImport({ AuditedBillingApp });
    const client = await open(lazy);
    for (const cents of [1, 2]) await client.callTool('charge', { customer: 'acme', cents });

    expect(built).not.toHaveBeenCalled();
    expect(lazy).toHaveBeenCalledTimes(1);
    expect(capturedLogs.map(({ message }) => message)).toContainEqual(
      expect.stringMatching(/cannot be lazy: plugin "server-audit" has scope 'server'/),
    );
  });

  it('keeps the hooks of a tool class it shares with an app that loaded while the refused one was imported', async () => {
    const ran: string[] = [];

    @Tool({ name: 'wipe', description: 'Wipe a record', inputSchema: {} })
    class WipeTool extends ToolContext {
      @(FlowHooksOf('tools:call-tool').Will('execute'))
      check() {
        ran.push('check');
      }

      async execute() {
        ran.push('wipe');
        return 'wiped';
      }
    }

    @Tool({ name: 'other', description: 'Another tool', inputSchema: {} })
    class OtherTool extends ToolContext {
      async execute() {
        return 'other';
      }
    }

    @Skill({ name: 'howto', description: 'How to', instructions: 'Wipe it' })
    class HowToSkill {}

    @App({ id: 'alpha', name: 'Alpha', tools: [WipeTool, OtherTool] })
    class AlphaApp {}

    @App({ id: 'alpha', name: 'Alpha', tools: [WipeTool, OtherTool], skills: [HowToSkill] })
    class RefusedAlphaApp {}

    @App({ id: 'beta', name: 'Beta', tools: [WipeTool] })
    class BetaApp {}

    let importAlpha: (app: unknown) => void = () => undefined;
    const alphaImport = new Promise<unknown>((resolve) => (importAlpha = resolve));
    const server = (lazyAlpha: () => Promise<unknown>, extra: Partial<FrontMcpConfigInput> = {}) =>
      ({
        ...lazyServer(lazyAlpha, extra),
        apps: [
          { id: 'alpha', name: 'Alpha', lazy: lazyAlpha },
          { id: 'beta', name: 'Beta', lazy: async () => BetaApp },
        ],
      }) as FrontMcpConfigInput;
    const shared = await buildManifest(server(async () => AlphaApp));
    const client = await connect(server(() => alphaImport, { manifest: shared }));
    clients.push(client);
    const tools = (await client.listTools()) as Array<{ name: string }>;
    const wipeOfBeta = tools.find(({ name }) => name.includes('beta'))?.name ?? '';

    const refused = client.callTool('other', {});
    await client.callTool(wipeOfBeta, {});
    importAlpha(RefusedAlphaApp);
    expect(textOf(await refused)).toContain('LAZY_APP_LOAD_FAILED');
    ran.length = 0;
    await client.callTool(wipeOfBeta, {});

    expect(ran).toEqual(['check', 'wipe']);
  });

  it('does not start an app whose import resolves after the server shut down', async () => {
    const lifecycle: string[] = [];

    @Provider({ name: 'late-connection' })
    class LateConnection {
      onBootstrap() {
        lifecycle.push('bootstrap');
      }
      onReady() {
        lifecycle.push('ready');
      }
    }

    @App({ id: 'billing', name: 'Billing', providers: [LateConnection], tools: [billingEntries.ChargeTool] })
    class LateBillingApp {}

    let finishImport: () => void = () => undefined;
    const imported = new Promise<void>((resolve) => (finishImport = resolve));
    const lazy = jest.fn(async () => {
      await imported;
      return { LateBillingApp };
    });
    const client = await connect(lazyServer(lazy, { manifest }));
    const call = client.callTool('charge', { customer: 'acme', cents: 1 }).catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 20));

    await client.close();
    finishImport();
    await call;
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(lazy).toHaveBeenCalledTimes(1);
    expect(lifecycle).toEqual([]);
  });

  it('imports the app for a completion of its prompt', async () => {
    const lazy = billingImport();
    const client = await open(lazy);

    await client.complete({ ref: { type: 'ref/prompt', name: 'dunning' }, argument: { name: 'customer', value: 'a' } });

    expect(lazy).toHaveBeenCalledTimes(1);
  });

  it('answers a failed resource read, prompt get and completion with the same typed error', async () => {
    const lazy = jest.fn<Promise<unknown>, []>().mockRejectedValue(new Error('disk on fire'));
    const client = await open(lazy);

    await expect(client.readResource('billing://plans')).rejects.toThrow(/App "Billing" could not be loaded/);
    await expect(client.getPrompt('dunning', { customer: 'acme' })).rejects.toThrow(/could not be loaded/);
    await expect(
      client.complete({ ref: { type: 'ref/prompt', name: 'dunning' }, argument: { name: 'customer', value: 'a' } }),
    ).rejects.toThrow(/App "Billing" could not be loaded/);
    expect(lazy).toHaveBeenCalledTimes(3);
  });
});

const APPROVAL: Record<string, unknown> = { approval: true };

@Plugin({ name: 'lazy-approval', enforcesMetadata: ['approval'] })
class ApprovalPlugin {
  @(FlowHooksOf('tools:call-tool').Will('execute'))
  gate() {
    // enforcement itself is not under test here
  }
}

@Tool({ name: 'payout', description: 'Pay a vendor', inputSchema: {}, ...APPROVAL })
class PayoutTool extends ToolContext {
  async execute() {
    return 'paid';
  }
}

@Tool({
  name: 'export_ledger',
  description: 'Export the ledger',
  inputSchema: {},
  rateLimit: { maxRequests: 1, windowMs: 60_000 },
})
class ExportLedgerTool extends ToolContext {
  async execute() {
    return 'exported';
  }
}

@App({ id: 'billing', name: 'Billing', tools: [PayoutTool, ExportLedgerTool] })
class GuardedBillingApp {}

@Tool({
  name: 'export_report',
  description: 'Export a report',
  inputSchema: {},
  rateLimit: { maxRequests: 1, windowMs: 60_000 },
})
class ExportReportTool extends ToolContext {
  async execute() {
    return 'reported';
  }
}

@App({ id: 'reports', name: 'Reports', tools: [ExportReportTool] })
class ReportsApp {}

const guardManagers = jest.mocked(createGuardManager);

describe('the startup checks of a lazy app loaded by a call', () => {
  useMidRateLimitWindow(60_000);

  const guarded = billingImport({ GuardedBillingApp });

  /** Billing and reports, both lazy, each with a rate-limited tool. */
  const twoLazyApps = (extra: Partial<FrontMcpConfigInput> = {}): FrontMcpConfigInput =>
    ({
      info: { name: 'lazy-apps', version: '1.0.0' },
      apps: [
        { id: 'billing', name: 'Billing', lazy: guarded },
        { id: 'reports', name: 'Reports', lazy: async () => ({ ReportsApp }) },
      ],
      plugins: [ApprovalPlugin],
      logging: { level: LogLevel.Off },
      ...extra,
    }) as FrontMcpConfigInput;

  afterEach(() => {
    guardManagers.mockImplementation(jest.requireActual('@frontmcp/guard').createGuardManager);
  });

  it('sets up one guard when two lazy apps with rate limits load at once', async () => {
    const client = await connect(twoLazyApps({ manifest: await buildManifest(twoLazyApps()) }));
    const actual = jest.requireActual<typeof import('@frontmcp/guard')>('@frontmcp/guard').createGuardManager;
    // A guard that takes a while to set up, as one on Redis does
    guardManagers.mockImplementation(async (options) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return actual(options);
    });
    guardManagers.mockClear();

    const [ledger, report] = await Promise.all([
      client.callTool('export_ledger', {}),
      client.callTool('export_report', {}),
    ]);
    const [ledgerAgain, reportAgain] = await Promise.all([
      client.callTool('export_ledger', {}),
      client.callTool('export_report', {}),
    ]);
    await client.close();

    expect(guardManagers).toHaveBeenCalledTimes(1);
    expect(textOf(ledger)).toContain('exported');
    expect(textOf(report)).toContain('reported');
    expect(textOf(ledgerAgain)).toMatch(/rate limit/i);
    expect(textOf(reportAgain)).toMatch(/rate limit/i);
  });

  it('keeps the publicAccess guard startup set up when throttle is off and a lazy app loads', async () => {
    const config = (extra: Partial<FrontMcpConfigInput> = {}) =>
      lazyServer(guarded, {
        plugins: [ApprovalPlugin],
        throttle: { enabled: false },
        auth: { mode: 'public', publicAccess: { rateLimit: 5 } },
        ...extra,
      } as Partial<FrontMcpConfigInput>);
    const manifestOfGuarded = await buildManifest(config());
    guardManagers.mockClear();
    const client = await connect(config({ manifest: manifestOfGuarded }));
    expect(guardManagers).toHaveBeenCalledTimes(1);

    await client.callTool('export_ledger', {});
    await client.close();

    expect(guardManagers).toHaveBeenCalledTimes(1);
  });

  it('sets up the guard its tools rate limits need', async () => {
    const manifestOfGuarded = await buildManifest(lazyServer(guarded, { plugins: [ApprovalPlugin] }));
    const client = await connect(lazyServer(guarded, { manifest: manifestOfGuarded, plugins: [ApprovalPlugin] }));

    const first = await client.callTool('export_ledger', {});
    const second = await client.callTool('export_ledger', {});
    await client.close();

    expect(textOf(first)).toContain('exported');
    expect(second).toEqual(expect.objectContaining({ isError: true }));
    expect(textOf(second)).toMatch(/rate limit/i);
  });

  describe('while the storage of the rate limits is down', () => {
    const hooked = (flow: 'tools:call-tool' | 'resources:read-resource' | 'prompts:get-prompt') =>
      FlowHooksOf(flow).Will('execute') as MethodDecorator;
    @Tool({ name: 'pay', inputSchema: {}, rateLimit: { maxRequests: 100, windowMs: 60_000 } })
    class PayTool extends ToolContext {
      @hooked('tools:call-tool')
      check() {
        // only that the class has a hook matters
      }
      async execute() {
        return 'paid';
      }
    }
    @Resource({ name: 'rates', uri: 'billing://rates' })
    class RatesResource extends ResourceContext {
      @hooked('resources:read-resource')
      check() {
        // only that the class has a hook matters
      }
      async execute(uri: string) {
        return { contents: [{ uri, text: 'the rates' }] };
      }
    }
    @Prompt({ name: 'remind', arguments: [] })
    class RemindPrompt extends PromptContext {
      @hooked('prompts:get-prompt')
      check() {
        // only that the class has a hook matters
      }
      async execute() {
        return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text: 'remind them' } }] };
      }
    }
    @App({ id: 'billing', name: 'Billing', tools: [PayTool], resources: [RatesResource], prompts: [RemindPrompt] })
    class HookedApp {}

    it.each<[string, string, (client: DirectClient) => Promise<unknown>]>([
      ['tool', 'paid', (client) => client.callTool('pay', {})],
      ['resource', 'the rates', (client) => client.readResource('billing://rates')],
      ['prompt', 'remind them', (client) => client.getPrompt('remind')],
    ])('imports the app once for each request of a %s whose class has a hook', async (_kind, answer, request) => {
      const lazy = billingImport({ HookedApp });
      const client = await connect(lazyServer(lazy, { manifest: await buildManifest(lazyServer(lazy)) }));
      const { GuardStorageUnavailableError } = jest.requireActual<typeof import('@frontmcp/guard')>('@frontmcp/guard');
      guardManagers.mockRejectedValue(new GuardStorageUnavailableError('redis', new Error('ECONNREFUSED')));
      lazy.mockClear();

      for (const imports of [1, 2]) {
        const refused = await request(client).catch((error: Error) => error);
        expect(refused instanceof Error ? refused.message : textOf(refused)).toMatch(/could not be loaded/);
        expect(lazy).toHaveBeenCalledTimes(imports);
      }
      guardManagers.mockImplementation(jest.requireActual('@frontmcp/guard').createGuardManager);

      expect(textOf(await request(client))).toContain(answer);
      expect(lazy).toHaveBeenCalledTimes(3);
      await client.close();
      capturedLogs.length = 0;
    });
  });

  it('refuses to load an app with metadata no installed plugin enforces', async () => {
    const manifestOfGuarded = await buildManifest(lazyServer(guarded, { plugins: [ApprovalPlugin] }));
    const client = await connect(lazyServer(guarded, { manifest: manifestOfGuarded }));

    const result = await client.callTool('payout', {});
    await client.close();

    expect(textOf(result)).toContain('LAZY_APP_LOAD_FAILED');
    expect(capturedLogs.filter(({ level }) => level === LogLevel.Error).map(({ message }) => message)).toContainEqual(
      expect.stringContaining(`Tool "payout" declares 'approval'`),
    );
    capturedLogs.length = 0;
  });

  describe('with metadata that the plugin of another lazy app enforces', () => {
    @Plugin({ name: 'desk-approval', enforcesMetadata: ['approval'] })
    class DeskApprovalPlugin {
      @(FlowHooksOf('tools:call-tool').Will('execute', { appliesTo: 'uncovered-apps' }))
      gate() {
        // enforcement itself is not under test here
      }
    }

    @Tool({ name: 'sign', description: 'Sign a payout', inputSchema: {} })
    class SignTool extends ToolContext {
      async execute() {
        return 'signed';
      }
    }

    @App({ id: 'desk', name: 'Desk', plugins: [DeskApprovalPlugin], tools: [SignTool] })
    class DeskApp {}

    /** Billing beside `desk`, whose plugin approves payouts, and reports, all lazy. */
    const lazyApps = async (
      billing: () => Promise<unknown>,
      desk: () => Promise<unknown> = async () => DeskApp,
      others: object[] = [{ id: 'reports', name: 'Reports', lazy: async () => ({ ReportsApp }) }],
      deskSwitch: { enabled?: boolean | EnabledSource } = {},
    ) => {
      const config = (extra: Partial<FrontMcpConfigInput> = {}) =>
        lazyServer(billing, {
          apps: [
            { id: 'billing', name: 'Billing', lazy: billing },
            { id: 'desk', name: 'Desk', lazy: desk, ...deskSwitch },
            ...others,
          ],
          ...extra,
        } as Partial<FrontMcpConfigInput>);
      const listed = await buildManifest(config());
      capturedLogs.length = 0;
      return connect(config({ manifest: listed }));
    };
    const failuresOf = (app: string) =>
      capturedLogs.map(({ message }) => message).filter((message) => message.startsWith(`App "${app}" could not`));
    /** What the caller reads, without the stack trace a development server adds. */
    const answerOf = (result: unknown) => {
      return JSON.stringify(result, (key, value: unknown) => (key === 'stack' ? undefined : value));
    };
    const WAITS = 'Another lazy app of this server has to be loaded first. The server log names it.';

    afterEach(() => {
      capturedLogs.length = 0;
    });

    it('imports it again once that app is loaded, and not before', async () => {
      const billing = billingImport({ GuardedBillingApp });
      const client = await lazyApps(billing);
      billing.mockClear();

      const early = [await client.callTool('payout', {}), await client.callTool('payout', {})];
      expect(billing).toHaveBeenCalledTimes(1);
      const signed = await client.callTool('sign', {});
      const paid = await client.callTool('payout', {});
      await client.close();

      for (const refused of early) {
        expect(refused).toEqual(
          expect.objectContaining({
            _meta: expect.objectContaining({
              code: 'LAZY_APP_LOAD_FAILED',
              app: 'Billing',
              retryable: false,
              remedy: { say: WAITS },
            }),
          }),
        );
      }
      expect(textOf(signed)).toContain('signed');
      expect(textOf(paid)).toContain('paid');
      expect(billing).toHaveBeenCalledTimes(2);
      expect(failuresOf('billing')).toEqual([
        expect.stringContaining('(a call imports it again once lazy app "desk" or "reports" is loaded'),
      ]);
    });

    it('names the apps it waits for in the log alone, once', async () => {
      const off = switchSource(false);
      const client = await lazyApps(billingImport({ GuardedBillingApp }), undefined, undefined, { enabled: off });

      const answers = [answerOf(await client.callTool('payout', {})), answerOf(await client.callTool('payout', {}))];
      await client.close();

      for (const answer of answers) {
        expect(answer).toContain(WAITS);
        expect(answer).not.toMatch(/desk|reports|waitsFor/i);
      }
      expect(failuresOf('billing')).toEqual([
        expect.stringContaining(
          '(a call imports it again once lazy app "desk" (which may be switched off) or "reports" is loaded, which may ' +
            'bring the guard; a call to one of its tools, resources or prompts loads it)',
        ),
      ]);
    });

    it('refuses it for good once every other lazy app is loaded and none enforces the metadata', async () => {
      @App({ id: 'desk', name: 'Desk', tools: [SignTool] })
      class DeskWithoutPlugin {}

      const billing = billingImport({ GuardedBillingApp });
      const desk = jest.fn<Promise<unknown>, []>().mockResolvedValueOnce(DeskApp).mockResolvedValue(DeskWithoutPlugin);
      const client = await lazyApps(billing, desk);
      billing.mockClear();

      for (const tool of ['payout', 'sign', 'payout', 'export_report', 'payout', 'payout']) {
        await client.callTool(tool, {});
      }
      const refused = await client.callTool('payout', {});
      await client.close();

      expect(textOf(refused)).toContain('restart the server');
      expect(billing).toHaveBeenCalledTimes(3);
      expect(failuresOf('billing')).toEqual([
        expect.stringContaining('once lazy app "desk" or "reports" is loaded'),
        expect.stringContaining('once lazy app "reports" is loaded'),
        expect.stringContaining('restart the server once it is fixed'),
      ]);
    });

    it('does not wait for one that is switched off, which no call loads', async () => {
      const client = await lazyApps(
        billingImport({ GuardedBillingApp }),
        undefined,
        [{ id: 'reports', name: 'Reports', enabled: false, lazy: async () => ({ ReportsApp }) }],
        { enabled: false },
      );

      const refused = await client.callTool('payout', {});
      await client.close();

      expect(refused).toEqual(
        expect.objectContaining({ _meta: expect.objectContaining({ app: 'Billing', retryable: false }) }),
      );
      expect(textOf(refused)).toContain('restart the server');
      expect(failuresOf('billing')).toEqual([expect.stringContaining('restart the server once it is fixed')]);
    });

    it('does not wait for one that waits for it, or that failed for good', async () => {
      @Tool({ name: 'sign', description: 'Sign a payout', inputSchema: {}, ...APPROVAL })
      class SealedSignTool extends SignTool {}

      @App({ id: 'desk', name: 'Desk', tools: [SealedSignTool] })
      class SealedDeskApp {}

      @Skill({ name: 'reporting', description: 'How to report', instructions: 'Export the report.' })
      class ReportingSkill {}

      @App({ id: 'reports', name: 'Reports', tools: [ExportReportTool], skills: [ReportingSkill] })
      class RefusedReportsApp {}

      const isListed = { value: true };
      const billing = billingImport({ GuardedBillingApp });
      const desk = async () => (isListed.value ? DeskApp : SealedDeskApp);
      const reports = async () => (isListed.value ? ReportsApp : RefusedReportsApp);
      const client = await lazyApps(billing, desk, [{ id: 'reports', name: 'Reports', lazy: reports }]);
      isListed.value = false;

      const waiting: boolean[] = [];
      for (const tool of ['payout', 'sign', 'payout', 'export_report', 'payout', 'sign', 'payout']) {
        waiting.push(answerOf(await client.callTool(tool, {})).includes(WAITS));
      }
      await client.close();

      expect(waiting).toEqual([true, true, true, false, false, false, false]);
      const forGood = expect.stringContaining('(restart the server once it is fixed)');
      expect(failuresOf('billing')).toEqual([expect.stringContaining('app "desk" or "reports" is loaded'), forGood]);
      // Billing waits for reports too, so a call may still load it
      expect(failuresOf('desk')).toEqual([expect.stringContaining('app "billing" or "reports" is loaded'), forGood]);
    });
  });
});
