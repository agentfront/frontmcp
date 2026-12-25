/**
 * Hook order: the `HookPhase` bands, `before` / `after` constraints within a stage, the boot check that refuses a
 * cycle and warns about a target no hook matches, and the validation of the hook options.
 */
import 'reflect-metadata';

import { FlowHooksOf, FrontMcpFlowHookTokens, HookPhase, type HookMetadata } from '../../common';
import { HookOrderCycleError, InvalidDecoratorMetadataError } from '../../errors';
import { sortStageMap, type StageEntry, type StageMap } from '../../flows/flow.stages';
import { checkHookOrder } from '../hook-order';

class SetupGatePlugin {}
class FeatureGatePlugin {}
class AuditPlugin {}
class TenantProvider {}

interface HookSpec {
  target: object;
  method?: string;
  pluginName?: string;
  priority?: number;
  before?: string[];
  after?: string[];
  type?: HookMetadata['type'];
  stage?: string;
  flowStep?: boolean;
  warnOnly?: true;
}

function hookOf(spec: HookSpec): HookMetadata {
  return {
    flow: 'tools:call-tool',
    stage: spec.stage ?? 'execute',
    type: spec.type ?? 'will',
    method: spec.method ?? 'run',
    target: spec.target as HookMetadata['target'],
    pluginName: spec.pluginName,
    priority: spec.priority ?? 0,
    before: spec.before,
    after: spec.after,
    warnOnly: spec.warnOnly,
  };
}

/** The ids of `specs` in the order a stage runs them, registered in the order given. */
function runOrder(...specs: HookSpec[]): string[] {
  const entries: StageEntry<unknown>[] = specs.map((spec, index) => ({
    hook: hookOf(spec),
    flowStep: spec.flowStep,
    _priority: spec.priority ?? 0,
    _order: index,
    method: async () => undefined,
  }));
  const table: StageMap<unknown> = { willExecute: entries };
  sortStageMap(table);
  return table['willExecute'].map(({ hook }) => `${hook.pluginName ?? hook.target?.constructor.name}.${hook.method}`);
}

describe('HookPhase', () => {
  it('names priorities from resolve to shape, lowest first, with the default 0 between resolve and guard', () => {
    expect(HookPhase).toEqual({ resolve: -100, guard: 100, observe: 300, shape: 500 });
    expect(HookPhase.resolve).toBeLessThan(0);
    expect(HookPhase.guard).toBeGreaterThan(0);
  });

  it('leaves room to run a hook between two bands', () => {
    expect(
      runOrder(
        { target: new AuditPlugin(), pluginName: 'audit', priority: HookPhase.observe },
        { target: new SetupGatePlugin(), pluginName: 'setup-gate', priority: HookPhase.guard + 10 },
        { target: new FeatureGatePlugin(), pluginName: 'feature-gate', priority: HookPhase.guard },
      ),
    ).toEqual(['feature-gate.run', 'setup-gate.run', 'audit.run']);
  });
});

describe('before / after within a stage', () => {
  it('runs a hook before the plugin its before names, whatever their priorities', () => {
    expect(
      runOrder(
        { target: new SetupGatePlugin(), pluginName: 'setup-gate', priority: -10 },
        { target: new FeatureGatePlugin(), pluginName: 'feature-gate', priority: 10, before: ['setup-gate'] },
      ),
    ).toEqual(['feature-gate.run', 'setup-gate.run']);
  });

  it('runs a hook after the class its after names', () => {
    expect(
      runOrder(
        { target: new AuditPlugin(), pluginName: 'audit', priority: -10, after: ['TenantProvider'] },
        { target: new TenantProvider(), priority: 10 },
      ),
    ).toEqual(['TenantProvider.run', 'audit.run']);
  });

  it("names one hook of a plugin with .method, and leaves the plugin's other hooks where priority puts them", () => {
    expect(
      runOrder(
        { target: new SetupGatePlugin(), pluginName: 'setup-gate', method: 'early', priority: 0 },
        { target: new SetupGatePlugin(), pluginName: 'setup-gate', method: 'late', priority: 5 },
        { target: new FeatureGatePlugin(), pluginName: 'feature-gate', priority: 10, before: ['setup-gate.late'] },
      ),
    ).toEqual(['setup-gate.early', 'feature-gate.run', 'setup-gate.late']);
  });

  it('matches a plugin hook by its class name too', () => {
    expect(
      runOrder(
        { target: new SetupGatePlugin(), pluginName: 'setup-gate', priority: -10 },
        { target: new FeatureGatePlugin(), pluginName: 'feature-gate', after: ['SetupGatePlugin.run'], priority: -20 },
      ),
    ).toEqual(['setup-gate.run', 'feature-gate.run']);
  });

  it('keeps priority, then registration order, for the hooks no constraint relates', () => {
    expect(
      runOrder(
        { target: new AuditPlugin(), pluginName: 'audit', priority: 0 },
        { target: new SetupGatePlugin(), pluginName: 'setup-gate', priority: 0 },
        { target: new TenantProvider(), priority: -5 },
        { target: new FeatureGatePlugin(), pluginName: 'feature-gate', priority: 20, before: ['setup-gate'] },
      ),
    ).toEqual(['TenantProvider.run', 'audit.run', 'feature-gate.run', 'setup-gate.run']);
  });

  it('moves the hook that declares before, not the hook it names, past the hooks of the bands between them', () => {
    expect(
      runOrder(
        { target: new TenantProvider(), priority: HookPhase.resolve },
        { target: new SetupGatePlugin(), pluginName: 'setup-gate', priority: HookPhase.guard },
        { target: new AuditPlugin(), pluginName: 'audit', priority: HookPhase.observe, before: ['TenantProvider'] },
      ),
    ).toEqual(['audit.run', 'TenantProvider.run', 'setup-gate.run']);
  });

  it('moves the hook that declares after, not the hook it names, past the hooks of the bands between them', () => {
    expect(
      runOrder(
        { target: new AuditPlugin(), pluginName: 'audit', priority: HookPhase.resolve, after: ['TenantProvider'] },
        { target: new SetupGatePlugin(), pluginName: 'setup-gate', priority: HookPhase.guard },
        { target: new TenantProvider(), priority: HookPhase.shape },
      ),
    ).toEqual(['setup-gate.run', 'TenantProvider.run', 'audit.run']);
  });

  it('moves a hook before a hook that is itself moved by before', () => {
    expect(
      runOrder(
        { target: new TenantProvider(), priority: HookPhase.resolve },
        { target: new SetupGatePlugin(), pluginName: 'setup-gate', priority: HookPhase.guard },
        { target: new AuditPlugin(), pluginName: 'audit', priority: HookPhase.observe, before: ['TenantProvider'] },
        { target: new FeatureGatePlugin(), pluginName: 'feature-gate', priority: HookPhase.shape, before: ['audit'] },
      ),
    ).toEqual(['feature-gate.run', 'audit.run', 'TenantProvider.run', 'setup-gate.run']);
  });

  it('ignores a constraint that names the hook itself, or another instance of the same hook', () => {
    expect(
      runOrder(
        { target: new SetupGatePlugin(), pluginName: 'setup-gate', priority: 1, before: ['setup-gate'] },
        { target: new SetupGatePlugin(), pluginName: 'setup-gate', priority: 0, before: ['setup-gate'] },
      ),
    ).toEqual(['setup-gate.run', 'setup-gate.run']);
  });

  it('does nothing for a target that matches no hook of the stage', () => {
    expect(
      runOrder(
        { target: new SetupGatePlugin(), pluginName: 'setup-gate', priority: -10 },
        { target: new FeatureGatePlugin(), pluginName: 'feature-gate', priority: 10, before: ['cache'] },
      ),
    ).toEqual(['setup-gate.run', 'feature-gate.run']);
  });

  it("never moves the flow's own step: a target naming its class matches nothing", () => {
    class CallToolFlow {}

    expect(
      runOrder(
        { target: new CallToolFlow(), method: 'execute', flowStep: true },
        { target: new AuditPlugin(), pluginName: 'audit', priority: 10, before: ['CallToolFlow'] },
      ),
    ).toEqual(['CallToolFlow.execute', 'audit.run']);
  });

  it('throws a HookOrderCycleError that names the hooks in a cycle', () => {
    let thrown: unknown;
    try {
      runOrder(
        { target: new AuditPlugin(), pluginName: 'audit' },
        { target: new SetupGatePlugin(), pluginName: 'setup-gate', before: ['feature-gate'] },
        { target: new FeatureGatePlugin(), pluginName: 'feature-gate', before: ['setup-gate.run'] },
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(HookOrderCycleError);
    const cycle = thrown as HookOrderCycleError;
    expect(cycle.hooks).toEqual(['setup-gate.run', 'feature-gate.run']);
    expect(cycle.message).toBe(
      "The before/after options of the will hooks on 'execute' of 'tools:call-tool' form a cycle: " +
        'setup-gate.run → feature-gate.run → setup-gate.run. Remove one of these constraints.',
    );
  });

  describe('in a cycle with a hook startup only warns about', () => {
    const plugin = (name: string, more: Partial<HookSpec> = {}): HookSpec => ({
      target: new (class {})(),
      pluginName: name,
      ...more,
    });

    it('leaves out what another hook asks of it first', () => {
      expect(
        runOrder(plugin('audit', { before: ['gate'] }), plugin('gate', { before: ['audit'], warnOnly: true })),
      ).toEqual(['gate.run', 'audit.run']);
    });

    it('leaves out its after next, and its before last', () => {
      expect(
        runOrder(
          plugin('last'),
          plugin('first', { before: ['last'] }),
          plugin('gate', { before: ['first'], after: ['last'], warnOnly: true }),
        ),
      ).toEqual(['gate.run', 'first.run', 'last.run']);
      expect(
        runOrder(
          plugin('one', { before: ['two'], warnOnly: true }),
          plugin('two', { before: ['one'], warnOnly: true, priority: -1 }),
        ),
      ).toEqual(['two.run', 'one.run']);
    });

    it('keeps the constraints of a hook that is not in the cycle', () => {
      expect(
        runOrder(
          plugin('cache'),
          plugin('gate', { before: ['cache'], warnOnly: true }),
          plugin('one', { before: ['two'], warnOnly: true }),
          plugin('two', { before: ['one'] }),
        ),
      ).toEqual(['gate.run', 'cache.run', 'one.run', 'two.run']);
    });
  });

  it('keeps the constraints of the hooks startup only warns about where there is no cycle', () => {
    expect(
      runOrder(
        { target: new AuditPlugin(), pluginName: 'audit' },
        { target: new FeatureGatePlugin(), pluginName: 'feature-gate', before: ['audit'], warnOnly: true },
      ),
    ).toEqual(['feature-gate.run', 'audit.run']);
  });
});

describe('checkHookOrder', () => {
  it('throws a HookOrderCycleError for a cycle among the hooks of one stage', () => {
    const hooks = [
      hookOf({ target: new SetupGatePlugin(), pluginName: 'setup-gate', after: ['feature-gate'] }),
      hookOf({ target: new FeatureGatePlugin(), pluginName: 'feature-gate', after: ['setup-gate'] }),
    ];

    expect(() => checkHookOrder([hooks], () => undefined)).toThrow(HookOrderCycleError);
  });

  it('warns once about a cycle that needs a hook startup only warns about', () => {
    const setup = { target: new SetupGatePlugin(), pluginName: 'setup-gate', after: ['feature-gate'] };
    const feature = { target: new FeatureGatePlugin(), pluginName: 'feature-gate', after: ['setup-gate'] };
    const audit = { target: new AuditPlugin(), pluginName: 'audit', warnOnly: true } as const;
    const warnings: string[] = [];
    const warn = (message: string) => warnings.push(message);
    const cycle = [hookOf(setup), hookOf({ ...feature, warnOnly: true })];

    checkHookOrder([cycle, cycle], warn);

    expect(warnings).toEqual([
      "The before/after options of the will hooks on 'execute' of 'tools:call-tool' form a cycle: " +
        'setup-gate.run → feature-gate.run → setup-gate.run. Remove one of these constraints. The server starts ' +
        "without 'feature-gate.run before setup-gate.run', so on this stage feature-gate.run runs after " +
        'setup-gate.run. FrontMCP 2.0 does not start with this cycle.',
    ]);
    expect(() => checkHookOrder([[hookOf(setup), hookOf(feature), hookOf(audit)]], warn)).toThrow(HookOrderCycleError);
  });

  it('relates only the hooks of the same flow, stage and type', () => {
    const hooks = [
      hookOf({ target: new SetupGatePlugin(), pluginName: 'setup-gate', after: ['feature-gate'] }),
      hookOf({ target: new FeatureGatePlugin(), pluginName: 'feature-gate', type: 'did', after: ['setup-gate'] }),
    ];
    const warnings: string[] = [];

    checkHookOrder([hooks], (message) => warnings.push(message));

    expect(warnings).toEqual([
      "Hook setup-gate.run (will 'execute' of 'tools:call-tool') names 'feature-gate' in after, " +
        'but no hook on that stage matches it, so it changes nothing. A target is a plugin name or the class ' +
        'that declares the hook, optionally followed by .method.',
      "Hook feature-gate.run (did 'execute' of 'tools:call-tool') names 'setup-gate' in after, " +
        'but no hook on that stage matches it, so it changes nothing. A target is a plugin name or the class ' +
        'that declares the hook, optionally followed by .method.',
    ]);
  });

  it('warns once per hook, naming every target of it that matches nothing', () => {
    const declared = { pluginName: 'feature-gate', before: ['cache', 'setup-gate'], after: ['tenant'] };
    const hooks = [
      hookOf({ target: new SetupGatePlugin(), pluginName: 'setup-gate' }),
      hookOf({ target: new FeatureGatePlugin(), ...declared }),
      hookOf({ target: new FeatureGatePlugin(), ...declared }),
    ];
    const warnings: string[] = [];

    checkHookOrder([hooks], (message) => warnings.push(message));

    expect(warnings).toEqual([
      "Hook feature-gate.run (will 'execute' of 'tools:call-tool') names 'cache' in before and 'tenant' in after, " +
        'but no hook on that stage matches them, so they change nothing. A target is a plugin name or the class ' +
        'that declares the hook, optionally followed by .method.',
    ]);
  });

  it('says nothing about hooks whose constraints all match', () => {
    const hooks = [
      hookOf({ target: new SetupGatePlugin(), pluginName: 'setup-gate' }),
      hookOf({ target: new FeatureGatePlugin(), pluginName: 'feature-gate', before: ['SetupGatePlugin'] }),
    ];
    const warn = jest.fn();

    checkHookOrder([hooks], warn);

    expect(warn).not.toHaveBeenCalled();
  });
});

describe('hook option validation', () => {
  const ToolHook = FlowHooksOf('tools:call-tool');

  it.each([
    [{ appliesTo: 'everywhere' }, 'appliesTo'],
    [{ before: 'setup-gate' }, 'before'],
    [{ after: [''] }, 'after'],
    [{ before: [' setup-gate '] }, 'before'],
    [{ before: [42] }, 'before'],
  ])('refuses %j where the hook is declared', (options, field) => {
    const invalid = options as Parameters<typeof ToolHook.Will>[1];

    expect(() => ToolHook.Will('execute', invalid)).toThrow(InvalidDecoratorMetadataError);
    expect(() => ToolHook.Will('execute', invalid)).toThrow(`"${field}"`);
  });

  it('keeps valid before, after and appliesTo on the hook metadata', () => {
    class OrderedPlugin {
      @ToolHook.Will('execute', { before: ['setup-gate'], after: ['TenantProvider.load'], appliesTo: 'all-apps' })
      run() {
        return undefined;
      }
    }
    const [hook] = Reflect.getMetadata(FrontMcpFlowHookTokens.hooks, OrderedPlugin) ?? [];

    expect(hook).toEqual(
      expect.objectContaining({ before: ['setup-gate'], after: ['TenantProvider.load'], appliesTo: 'all-apps' }),
    );
  });
});
