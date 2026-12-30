/** How a lazy app boots: from a manifest, eagerly in development without one, and refused when it cannot be lazy. */
import 'reflect-metadata';

import * as os from 'node:os';
import * as path from 'node:path';

import { z } from '@frontmcp/lazy-zod';
import { mkdtemp, rm, writeFile } from '@frontmcp/utils';

import {
  App,
  Duty,
  event,
  FlowHooksOf,
  Job,
  JobContext,
  LogLevel,
  Plugin,
  Skill,
  Tool,
  ToolContext,
  Worker,
  type FrontMcpConfigInput,
  type LocalAppMetadata,
} from '../../common';
import { connect } from '../../direct/connect';
import { DuplicateAppIdError, LazyAppConfigurationError } from '../../errors';
import { buildManifest } from '../../manifest/build-manifest';
import { SERVER_MANIFEST_FILE, type ServerManifest } from '../../manifest/server-manifest.schema';
import { normalizeApp } from '../app.utils';
import { BillingApp, billingImport, capturedLogs, CoreApp, lazyServer } from './lazy-app.fixtures';

async function boot(config: FrontMcpConfigInput) {
  const client = await connect(config);
  await client.close();
}

function infoLines(): string[] {
  return capturedLogs.filter(({ level }) => level === LogLevel.Info).map(({ message }) => message);
}

function withNodeEnv<T>(value: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env['NODE_ENV'];
  process.env['NODE_ENV'] = value;
  return run().finally(() => {
    process.env['NODE_ENV'] = previous;
  });
}

afterEach(() => {
  capturedLogs.length = 0;
});

describe('lazy app config', () => {
  it('normalizes a lazy app to a record that joins the server scope', () => {
    const lazy = billingImport();
    const record = normalizeApp({ name: 'Billing', id: 'billing', lazy });

    expect(record).toEqual(
      expect.objectContaining({
        kind: 'LAZY_IMPORT',
        metadata: expect.objectContaining({ id: 'billing', name: 'Billing', lazy, standalone: false }),
      }),
    );
    expect(lazy).not.toHaveBeenCalled();
  });

  it.each([
    [{ lazy: billingImport() }, /name/],
    [{ name: 'Billing', lazy: 'nope' }, /lazy/],
    [{ name: 'Billing', lazy: billingImport(), tools: [] }, /tools/],
    [{ name: 'Billing', lazy: billingImport(), enabled: 'yes' }, /enabled/],
  ])('refuses an invalid lazy app config %#', (config, message) => {
    expect(() => normalizeApp(config as never)).toThrow(LazyAppConfigurationError);
    expect(() => normalizeApp(config as never)).toThrow(message);
  });
});

describe('a lazy app without a manifest', () => {
  it('is loaded at startup in development, with one log line', async () => {
    const lazy = billingImport();
    const client = await connect(lazyServer(lazy));

    expect(lazy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(await client.listTools())).toContain('charge');
    await client.close();
    expect(infoLines().filter((line) => line.includes(SERVER_MANIFEST_FILE))).toEqual([
      expect.stringMatching(/No frontmcp\.manifest\.json .*lazy apps are loaded at startup.*frontmcp build/),
    ]);
  });

  it('stops a production server from starting, with a remedy', async () => {
    const lazy = billingImport();

    await withNodeEnv('production', async () => {
      await expect(boot(lazyServer(lazy))).rejects.toThrow(LazyAppConfigurationError);
      await expect(boot(lazyServer(lazy))).rejects.toThrow(
        /App "billing" is lazy.*frontmcp\.manifest\.json.*Run `frontmcp build`/,
      );
    });
    expect(lazy).not.toHaveBeenCalled();
  });

  it('is never loaded when its enabled is false', async () => {
    const lazy = billingImport();

    await boot(lazyServer(lazy, {}, { enabled: false }));

    expect(lazy).not.toHaveBeenCalled();
  });
});

describe('the manifest of a lazy app', () => {
  it('is built by importing the app, as frontmcp build does', async () => {
    const lazy = billingImport();

    const manifest = await buildManifest(lazyServer(lazy));

    expect(lazy).toHaveBeenCalledTimes(1);
    expect(manifest.apps).toContainEqual(expect.objectContaining({ id: 'billing', name: 'Billing' }));
    expect(manifest.tools.find((tool) => tool.name === 'charge')).toEqual(
      expect.objectContaining({ app: 'billing', owner: 'app:billing', aliases: ['billing.charge'] }),
    );
  });

  it("records the entries' own switches, not the lazy app's", async () => {
    const manifest = await buildManifest(lazyServer(billingImport(), {}, { enabled: false }));

    expect(manifest.tools.find((tool) => tool.name === 'charge')).not.toHaveProperty('enabled');
    expect(manifest.tools.find((tool) => tool.name === 'invoice_export')).toEqual(
      expect.objectContaining({ enabled: false }),
    );
  });

  it('is read from the path in @FrontMcp({ manifest })', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'lazy-app-manifest-'));
    try {
      const file = path.join(dir, SERVER_MANIFEST_FILE);
      await writeFile(file, JSON.stringify(await buildManifest(lazyServer(billingImport()))));
      const lazy = billingImport();

      await withNodeEnv('production', () => boot(lazyServer(lazy, { manifest: file })));

      expect(lazy).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("is found next to the server's entry script", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'lazy-app-entry-'));
    const entry = process.argv[1];
    try {
      await writeFile(
        path.join(dir, SERVER_MANIFEST_FILE),
        JSON.stringify(await buildManifest(lazyServer(billingImport()))),
      );
      process.argv[1] = path.join(dir, 'main.js');
      const lazy = billingImport();

      await withNodeEnv('production', () => boot(lazyServer(lazy)));

      expect(lazy).not.toHaveBeenCalled();
    } finally {
      process.argv[1] = entry;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("lists a lazy app in its own scope with splitByApp, and imports it on that scope's first call", async () => {
    const split: Partial<FrontMcpConfigInput> = { splitByApp: true } as Partial<FrontMcpConfigInput>;
    const manifest = await buildManifest(lazyServer(billingImport(), split));
    const lazy = billingImport();
    const client = await connect(lazyServer(lazy, { ...split, manifest }), { app: 'billing' });

    expect(JSON.stringify(await client.listTools())).toContain('charge');
    expect(lazy).not.toHaveBeenCalled();
    expect(JSON.stringify(await client.callTool('charge', { customer: 'acme', cents: 1 }))).toContain('R-acme');
    expect(lazy).toHaveBeenCalledTimes(1);
    await client.close();
  });

  it('is read from the bundle of a serverless build, where no file is next to the entry script', async () => {
    const lazy = billingImport();
    const bundle = globalThis as Record<symbol, unknown>;
    const bundled = Symbol.for('frontmcp:server-manifest');
    bundle[bundled] = await buildManifest(lazyServer(billingImport()));

    try {
      await withNodeEnv('production', () => boot(lazyServer(lazy)));
      const split = { ...(bundle[bundled] as ServerManifest), apps: [] };
      await withNodeEnv('production', () =>
        expect(boot(lazyServer(lazy, { manifest: split }))).rejects.toThrow(
          /@FrontMcp\(\{ manifest \}\) does not list it/,
        ),
      );
    } finally {
      delete bundle[bundled];
    }
    expect(lazy).not.toHaveBeenCalled();
  });

  it('refuses a manifest that is not a frontmcp.manifest.json', async () => {
    const config = lazyServer(billingImport(), { manifest: { manifestVersion: 99 } as unknown as ServerManifest });

    await expect(boot(config)).rejects.toThrow(/manifest/);
  });

  it('refuses a lazy app the manifest lists with skills', async () => {
    const manifest = await buildManifest(lazyServer(billingImport()));
    const withSkill: ServerManifest = {
      ...manifest,
      skills: [
        {
          name: 'refunds',
          owner: 'app:billing',
          app: 'billing',
          path: 'refunds',
          description: 'Refunds',
          visibility: 'both',
          tools: [],
        },
      ],
    };

    await expect(boot(lazyServer(billingImport(), { manifest: withSkill }))).rejects.toThrow(
      /App "billing" cannot be lazy: .*skill "refunds"/,
    );
  });
});

@Skill({ name: 'refunds', description: 'How to refund', instructions: 'Refund within 30 days.' })
class RefundsSkill {}

@Job({ name: 'nightly', inputSchema: {}, outputSchema: {} })
class NightlyJob extends JobContext {
  async execute() {
    return {};
  }
}

@Tool({ name: 'gated', inputSchema: {}, authorities: 'admin' })
class GatedTool extends ToolContext {
  async execute() {
    return 'ok';
  }
}

@Tool({ name: 'live', inputSchema: {}, enabled: { get: () => true, subscribe: () => () => undefined } })
class LiveTool extends ToolContext {
  async execute() {
    return 'ok';
  }
}

@Plugin({ name: 'every-app-gate', scope: 'server' })
class EveryAppGatePlugin {
  @(FlowHooksOf('tools:call-tool').Will('execute'))
  gate() {
    // a guard for every app's calls
  }
}

@Plugin({ name: 'wrapper', plugins: [EveryAppGatePlugin] })
class WrapperPlugin {}

@Plugin({ name: 'list-filter' })
class ListFilterPlugin {
  @(FlowHooksOf('tools:list-tools').Did('resolveConflicts'))
  filter() {
    // hides tools from every app's list
  }
}

@Plugin({ name: 'setup-gate' })
class SetupGatePlugin {
  @(FlowHooksOf('tools:call-tool').Will('execute', { appliesTo: 'all-apps' }))
  gate() {
    // a setup gate for every app
  }
}

@Plugin({ name: 'uncovered-gate' })
class UncoveredGatePlugin {
  @(FlowHooksOf('tools:call-tool').Will('execute', { appliesTo: 'uncovered-apps' }))
  gate() {
    // a guard for the apps that do not install this plugin
  }
}

@Plugin({ name: 'review-gate', enforcesMetadata: ['reviewTicket'] })
class ReviewGatePlugin {
  @(FlowHooksOf('tools:call-tool').Will('execute', { appliesTo: 'uncovered-apps' }))
  gate() {
    // refuses a call to an entry that declares `reviewTicket`, which startup checks is enforced
  }
}

@Duty({ every: 60_000, scope: 'machine' })
class SweepDuty {
  async run() {
    // runs once the server serves
  }
}

@Worker({ scope: 'process' })
class InboxWatcher {
  async run() {
    // starts once the server serves
  }
}

const READ_BY_PLUGINS: Record<string, unknown> = {
  featureFlag: 'beta-billing',
  codecall: { enabledInCodeCall: false },
};

@Tool({ name: 'flagged', inputSchema: {}, ...READ_BY_PLUGINS })
class FlaggedTool extends ToolContext {
  async execute() {
    return 'ok';
  }
}

@Tool({ name: 'flag_free', inputSchema: {} })
class FlaggedFreeTool extends ToolContext {
  async execute() {
    return 'ok';
  }
}

const invoicePaid = event({ name: 'invoice.paid', payloadSchema: { invoiceId: z.string() } });

describe('an app that cannot be lazy', () => {
  it.each<[string, Partial<LocalAppMetadata>, RegExp]>([
    ['skills', { skills: [RefundsSkill] }, /skills/],
    ['jobs', { jobs: [NightlyJob] }, /jobs/],
    ['events', { events: [invoicePaid] }, /it declares events/],
    ['its own auth', { auth: { mode: 'public' } }, /auth/],
    ['a standalone scope', { standalone: true }, /standalone/],
    ['an entry with authorities', { tools: [GatedTool] }, /tool "gated".*authorities/],
    ['an entry with its own enabled source', { tools: [LiveTool] }, /tool "live".*enabled/],
    ['a server-scoped plugin', { plugins: [EveryAppGatePlugin] }, /plugin "every-app-gate" has scope 'server'/],
    ['a nested server-scoped plugin', { plugins: [WrapperPlugin] }, /plugin "every-app-gate" has scope 'server'/],
    ['a hook on a list flow', { plugins: [ListFilterPlugin] }, /hook list-filter\.filter is on tools:list-tools/],
    ['a hook for all apps', { plugins: [SetupGatePlugin] }, /hook setup-gate\.gate applies to all apps/],
    ['a duty', { providers: [SweepDuty] }, /duties \("SweepDuty"\)/],
    ['a worker', { providers: [InboxWatcher] }, /workers \("InboxWatcher"\), which start with the server/],
    [
      'an entry with metadata a plugin reads from its placeholder',
      { tools: [FlaggedTool] },
      /tool "flagged" declares 'featureFlag'.*tool "flagged" declares 'codecall'/,
    ],
  ])('fails startup when it declares %s', async (_what, extra, message) => {
    @App({ id: 'billing', name: 'Billing', ...extra })
    class UnsupportedApp {}

    const failure = connect(lazyServer(billingImport({ UnsupportedApp })));

    await expect(failure).rejects.toThrow(LazyAppConfigurationError);
    await expect(failure).rejects.toThrow(message);
  });

  it('fails startup when the import is not an @App class', async () => {
    await expect(connect(lazyServer(billingImport({ notAnApp: 1 })))).rejects.toThrow(
      /App "billing": the lazy import resolved to no @App class/,
    );
  });

  it('fails startup when the imported app has another id', async () => {
    @App({ id: 'payments', name: 'Payments' })
    class PaymentsApp {}

    await expect(connect(lazyServer(billingImport({ default: PaymentsApp })))).rejects.toThrow(
      /App "billing".*imported app "payments"/,
    );
  });

  it('fails startup when another app has its id', async () => {
    const lazyCore = { id: 'core', name: 'Core', lazy: billingImport({ default: CoreApp }) };
    const config = { ...lazyServer(billingImport()), apps: [CoreApp, lazyCore] } as FrontMcpConfigInput;

    await expect(connect(config)).rejects.toThrow(DuplicateAppIdError);
  });

  it('loads an app with a hook for apps without its plugin, and warns that 1.13 refuses it', async () => {
    @App({ id: 'billing', name: 'Billing', tools: [FlaggedFreeTool], plugins: [UncoveredGatePlugin] })
    class UncoveredBillingApp {}

    const client = await connect(lazyServer(billingImport({ UncoveredBillingApp })));

    expect(JSON.stringify(await client.listTools())).toContain('flag_free');
    const warnings = capturedLogs.filter(({ level }) => level === LogLevel.Warn).map(({ message }) => message);
    expect(warnings.filter((line) => line.includes('uncovered-gate.gate'))).toEqual([
      expect.stringMatching(/applies to apps without its plugin.*FrontMCP 1\.13 refuses it.*enforcesMetadata/),
    ]);
    await client.close();
  });

  it('accepts a hook for apps without its plugin when the plugin declares the metadata it enforces', async () => {
    @App({ id: 'billing', name: 'Billing', tools: [FlaggedFreeTool], plugins: [ReviewGatePlugin] })
    class ReviewedBillingApp {}

    const client = await connect(lazyServer(billingImport({ ReviewedBillingApp })));

    expect(JSON.stringify(await client.listTools())).toContain('flag_free');
    expect(capturedLogs.filter(({ message }) => message.includes('review-gate.gate'))).toEqual([]);
    await client.close();
  });

  it("applies the input policy of the app once it loads: 'fail' refuses an undeclared argument", async () => {
    @Tool({ name: 'strict_charge', inputSchema: { amount: z.number() } })
    class StrictChargeTool extends ToolContext {
      async execute(input: { amount: number }) {
        return `charged ${input.amount}`;
      }
    }

    @App({ id: 'billing', name: 'Billing', tools: [StrictChargeTool], input: { undeclaredKeys: 'fail' } })
    class StrictBillingApp {}

    const client = await connect(lazyServer(billingImport({ StrictBillingApp })));
    const answer = await client.callTool('strict_charge', { amount: 5, amountCents: 500 }).then(
      (result) => JSON.stringify(result),
      (error: Error) => error.message,
    );

    expect(answer).toContain("Unknown arguments: 'amountCents'");
    await client.close();
  });

  it('accepts a module whose default export is the app', async () => {
    const client = await connect(lazyServer(billingImport({ default: BillingApp })));

    expect(JSON.stringify(await client.listTools())).toContain('charge');
    await client.close();
  });
});
