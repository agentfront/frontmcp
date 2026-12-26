import 'reflect-metadata';

import { Provider } from '../../common/decorators';
import type { HookEntry, ScopeEntry } from '../../common/entries';
import { type HookType, type ProviderType } from '../../common/interfaces';
import { ProviderScope, type HookContextRun, type HookMetadata, type HookOptions } from '../../common/metadata';
import { HookKind, type HookRecord } from '../../common/records';
import { ToolHook } from '../../index';
import ProviderRegistry from '../../provider/provider.registry';
import { hookRunsOf } from '../hook-order';
import HookRegistry, { UNKNOWN_ENTRY_OWNER } from '../hook.registry';
import {
  bindContextHookTargets,
  declaredProviderHooks,
  normalizeHooksFromCls,
  normalizeHooksFromProviders,
} from '../hooks.utils';
import { hookClassOf } from '../provider-class-hooks';

@Provider({ name: 'context-audit', scope: ProviderScope.CONTEXT })
class ContextAudit {
  @ToolHook.Will('execute')
  onInstance() {
    // runs on the run's instance
  }

  @ToolHook.Did('execute')
  static onClass() {
    // runs on the class
  }
}

@Provider({ name: 'global-audit' })
class GlobalAudit {
  @ToolHook.Will('execute')
  audit() {
    // runs on the singleton
  }
}

const RUN = { sessionKey: 'hooks-utils', contextProviders: new Map(), contextSource: {} } as unknown as HookContextRun;

function entry(metadata: Partial<HookMetadata>): Pick<HookEntry, 'metadata'> {
  return {
    metadata: { flow: 'tools:call-tool', stage: 'execute', type: 'will', method: 'm', target: null, ...metadata },
  };
}

describe('normalizeHooksFromCls', () => {
  const isAdmin = () => true;

  /** A class whose base class declares the hook with `base`, and which declares it again with `own`. */
  function declaringTwice(base: HookOptions<unknown>, own: HookOptions<unknown>) {
    class Base {
      @ToolHook.Will('execute', { filter: isAdmin, ...base })
      record() {
        // not run here
      }
      @ToolHook.Will('execute')
      other() {
        // not run here
      }
    }
    class Audit extends Base {
      @ToolHook.Will('execute', { appliesTo: 'all-apps', ...own })
      override record() {
        // not run here
      }
    }
    return Audit;
  }

  const sharedBy = (cls: unknown) =>
    normalizeHooksFromCls(cls)
      .filter(({ metadata }) => metadata.method === 'record')
      .map(({ metadata }) => metadata.declaredAgain);

  it.each<[HookOptions<unknown>, HookOptions<unknown>]>([
    [{}, {}],
    [{ priority: 5 }, { priority: 5 }],
    [{ before: ['a', 'b'] }, { before: ['b', 'a', 'b'] }],
    [{ after: ['a', 'b'] }, { after: ['b', 'a'] }],
  ])('relates the hooks a class declares again for the same place, %j and %j', (base, own) => {
    const hooks = normalizeHooksFromCls(declaringTwice(base, own));
    const [first, second] = sharedBy(declaringTwice(base, own));

    expect(first).toEqual(expect.any(Object));
    expect(second).toBe(first);
    expect(hooks.find(({ metadata }) => metadata.method === 'other')?.metadata.declaredAgain).toBeUndefined();
  });

  it.each<[HookOptions<unknown>, HookOptions<unknown>]>([
    [{}, { priority: 5 }],
    [{ before: ['a'] }, { after: ['a'] }],
  ])('relates none at another place, %j and %j', (base, own) => {
    expect(sharedBy(declaringTwice(base, own))).toEqual([undefined, undefined]);
  });

  it('relates no hooks of two registrations of the class', () => {
    const Audit = declaringTwice({}, {});

    expect(sharedBy(Audit)[0]).not.toBe(sharedBy(Audit)[0]);
  });
});

describe('normalizeHooksFromProviders', () => {
  it('collects instance hooks of CONTEXT providers with a per-run target, and static hooks on their class', async () => {
    const providers = new ProviderRegistry([ContextAudit, GlobalAudit]);
    await providers.ready;

    const records = normalizeHooksFromProviders(providers);
    const byMethod = new Map(records.map((record) => [record.metadata.method, record.metadata]));

    expect(byMethod.get('onInstance')?.contextTarget).toEqual(expect.any(Function));
    expect(byMethod.get('onClass')?.target).toBe(ContextAudit);
    expect(byMethod.get('audit')?.target).toBeInstanceOf(GlobalAudit);
    providers.dispose();
  });

  it('gives a hook that is declared without a priority the priority 0', async () => {
    const providers = new ProviderRegistry([GlobalAudit]);
    await providers.ready;

    expect(normalizeHooksFromProviders(providers).map((record) => record.metadata.priority)).toEqual([0]);
    providers.dispose();
  });

  it('keeps only the given tokens', async () => {
    const providers = new ProviderRegistry([ContextAudit, GlobalAudit]);
    await providers.ready;

    expect(normalizeHooksFromProviders(providers, new Set([GlobalAudit])).map((r) => r.metadata.method)).toEqual([
      'audit',
    ]);
    providers.dispose();
  });
});

describe('declaredProviderHooks', () => {
  it('returns nothing when the server declares no providers', async () => {
    const providers = new ProviderRegistry([GlobalAudit]);
    await providers.ready;

    expect(declaredProviderHooks(providers, undefined, { kind: 'scope', id: 's', ref: GlobalAudit })).toEqual([]);
    expect(declaredProviderHooks(providers, [], { kind: 'scope', id: 's', ref: GlobalAudit })).toEqual([]);
    providers.dispose();
  });

  it('owns the declared providers hooks by the scope', async () => {
    const providers = new ProviderRegistry([GlobalAudit]);
    await providers.ready;
    const owner = { kind: 'scope' as const, id: 's', ref: GlobalAudit };

    const hooks = declaredProviderHooks(providers, [GlobalAudit], owner);

    expect(hooks.map((h) => h.metadata.owner)).toEqual([owner]);
    providers.dispose();
  });
});

describe('bindContextHookTargets', () => {
  it('returns the hooks as they are when none is on a CONTEXT provider', async () => {
    const hooks = [entry({ method: 'a' }), entry({ method: 'b' })];
    await expect(bindContextHookTargets(hooks, RUN)).resolves.toEqual(hooks);
  });

  it('binds each CONTEXT provider hook to the instance of the run', async () => {
    const instance = { name: 'instance' };
    const resolved = jest.fn(async () => instance);
    const plain = entry({ method: 'plain' });

    const bound = await bindContextHookTargets([plain, entry({ method: 'resolved', contextTarget: resolved })], RUN);

    expect(bound.map((hook) => hook.metadata.method)).toEqual(['plain', 'resolved']);
    expect(bound[1].metadata.target).toBe(instance);
    expect(bound[1].metadata.contextTarget).toBeUndefined();
    expect(resolved).toHaveBeenCalledWith(RUN);
  });
});

class ContextClass {}

describe('ProviderRegistry.getContextProviders', () => {
  it('lists the CONTEXT-scoped providers, whose hooks are those of the class they promise', async () => {
    const registry = new ProviderRegistry([
      { name: 'class', provide: ContextClass, useClass: ContextClass, scope: ProviderScope.CONTEXT } as ProviderType,
      ContextAudit,
      {
        name: 'factory',
        provide: Symbol('factory'),
        scope: ProviderScope.CONTEXT,
        inject: () => [] as const,
        useFactory: () => ({}),
      } as ProviderType,
      GlobalAudit,
    ]);
    await registry.ready;

    expect(registry.getContextProviders().map(({ def }) => hookClassOf(def))).toEqual([
      ContextClass,
      ContextAudit,
      undefined,
    ]);
    registry.dispose();
  });
});

describe('HookRegistry order', () => {
  const scope = { logger: { child: () => scope.logger } } as unknown as ScopeEntry;

  function hookRegistry(): HookRegistry {
    const providers = { addRegistry: jest.fn(), getActiveScope: () => scope } as unknown as ProviderRegistry;
    return new HookRegistry(providers, []);
  }

  function record(method: string, priority: number, metadata: Partial<HookMetadata> = {}): HookRecord {
    const run = () => undefined;
    const target = { [method]: run } as unknown as HookMetadata['target'];
    return {
      kind: HookKind.METHOD_TOKEN,
      provide: run as unknown as HookType,
      metadata: { flow: 'tools:call-tool', stage: 'execute', type: 'will', method, target, priority, ...metadata },
    };
  }

  const methods = (hooks: HookEntry[]) => hooks.map((hook) => hook.metadata.method);

  it('lists a flow and its stages lowest priority first, in registration order on a tie', async () => {
    const registry = hookRegistry();
    await registry.registerHooks(false, record('a', 10), record('b', 0), record('c', 10), record('d', -5));

    expect(methods(registry.getFlowHooks('tools:call-tool'))).toEqual(['d', 'b', 'a', 'c']);
    expect(methods(registry.getFlowStageHooks('tools:call-tool', 'execute'))).toEqual(['d', 'b', 'a', 'c']);
    expect(methods(registry.getFlowHooksForOwner('tools:call-tool', 'desk'))).toEqual(['d', 'b', 'a', 'c']);
  });

  it('lists the hooks of an entry class lowest priority first', async () => {
    const registry = hookRegistry();
    class EntryClass {}
    const onEntry = (method: string, priority: number) =>
      record(method, priority, { target: EntryClass.prototype as HookMetadata['target'] });
    const onList = {
      ...onEntry('list', 0),
      metadata: { ...onEntry('list', 0).metadata, flow: 'tools:list-tools' as const },
    };
    await registry.registerHooks(EntryClass, onEntry('late', 5), onList, onEntry('early', -5));

    expect(methods(registry.getClsHooks(EntryClass))).toEqual(['early', 'list', 'late']);
    expect(methods(registry.getClsHooks(EntryClass, 'tools:call-tool'))).toEqual(['early', 'late']);
  });

  it('gives the order check the hooks of an entry class once, however often the class is registered', async () => {
    const registry = hookRegistry();
    class EntryClass {}
    const onEntry = (method: string) => record(method, 0, { target: EntryClass.prototype as HookMetadata['target'] });
    await registry.registerHooks(false, record('shared', 0));
    for (let i = 0; i < 3; i++) await registry.registerHooks(EntryClass, onEntry('first'), onEntry('second'));

    const runs = hookRunsOf(registry).map((run) => run.map((hook) => hook.method));

    expect(runs).toEqual([['shared'], ['shared', 'first', 'second']]);
    expect(registry.getHooks()).toHaveLength(7);
  });

  it('removes hooks from every index, keeping the others in order', async () => {
    const registry = hookRegistry();
    class EntryClass {}
    const onEntry = (method: string) => record(method, 0, { target: EntryClass.prototype as HookMetadata['target'] });
    await registry.registerHooks(false, record('a', 0), record('b', 1), record('c', 2));
    await registry.registerHooks(EntryClass, onEntry('kept'), onEntry('dropped'));
    const dropped = registry
      .getHooks()
      .filter((hook) => hook.metadata.method === 'b' || hook.metadata.method === 'dropped');

    registry.removeHooks(dropped);
    registry.removeHooks([]);

    expect(methods(registry.getHooks()).sort()).toEqual(['a', 'c', 'kept']);
    expect(methods(registry.getFlowHooks('tools:call-tool'))).toEqual(['a', 'c']);
    expect(methods(registry.getFlowStageHooks('tools:call-tool', 'execute'))).toEqual(['a', 'c']);
    expect(methods(registry.getClsHooks(EntryClass))).toEqual(['kept']);
    const recordedMethods = [...registry.recordsByCls.values()].flat().map((rec) => rec.metadata.method);
    expect(recordedMethods.sort()).toEqual(['a', 'c', 'kept']);
  });

  const ownedBy = (id: string) => ({ owner: { kind: 'app' as const, id, ref: Symbol(id) } });

  it.each<[HookMetadata['appliesTo'], string, string[]]>([
    ['own-app', 'desk', ['desk']],
    ['own-app', 'bank', ['shop']],
    ['all-apps', 'desk', ['desk']],
    ['all-apps', 'bank', ['desk']],
    ['all-apps', 'shop', ['desk', 'shop']],
  ])(
    "leaves another app's uncovered-apps hook out where the same hook runs already (%s, for the entries of %s)",
    async (appliesTo, ownerId, apps) => {
      class Gate {
        check() {
          // what it checks is not under test here
        }
      }
      const installedOn = (id: string, scope: HookMetadata['appliesTo']) =>
        record('check', 0, {
          ...ownedBy(id),
          appliesTo: scope,
          target: new Gate() as unknown as HookMetadata['target'],
        });
      const registry = hookRegistry();
      await registry.registerHooks(false, installedOn('desk', appliesTo), installedOn('shop', 'uncovered-apps'));

      const hooks = registry.getFlowHooksForOwner('tools:call-tool', ownerId);

      expect(hooks.map((hook) => hook.metadata.owner?.id)).toEqual(apps);
    },
  );

  it.each<[HookMetadata['appliesTo'], string[]]>([
    ['own-app', ['desk']],
    ['uncovered-apps', ['desk', 'bank']],
    ['all-apps', ['desk', 'shop', 'bank']],
  ])('knows the owners a hook that left it would run for (%s)', async (appliesTo, ownerIds) => {
    class Gate {
      check() {
        // what it checks is not under test here
      }
    }
    const installedOn = (id: string, scope?: HookMetadata['appliesTo']) =>
      record('check', 0, { ...ownedBy(id), appliesTo: scope, target: new Gate() as unknown as HookMetadata['target'] });
    const registry = hookRegistry();
    await registry.registerHooks(false, installedOn('shop'), installedOn('desk', appliesTo));
    const left = registry.getHooks()[1];
    const owners = (runs: (ownerId: string) => boolean) => ['desk', 'shop', 'bank'].filter(runs);
    const hooksFor = (ownerId: string): HookMetadata[] =>
      registry.getFlowHooksForOwner('tools:call-tool', ownerId).map(({ metadata }) => metadata as HookMetadata);
    const runBefore = owners((ownerId) => hooksFor(ownerId).includes(left.metadata));

    registry.removeHooks([left]);

    expect(runBefore).toEqual(ownerIds);
    expect(owners((ownerId) => registry.wouldRunFor(left, 'tools:call-tool', ownerId))).toEqual(ownerIds);
    expect(registry.wouldRunFor(left, 'tools:call-tool', undefined)).toBe(true);
    // An agent's own registry has the hooks of the agent's app too
    const ofAgent = (ownerId: string) => {
      const agentRegistry = hookRegistry();
      agentRegistry.inheritFrom(registry, ownerId);
      return agentRegistry.wouldRunFor(left, 'tools:call-tool', 'agent');
    };
    expect(owners(ofAgent)).toEqual(appliesTo === 'own-app' ? ['desk'] : ['desk', 'shop', 'bank']);
  });

  it('has another revision once the hooks that runs get change', async () => {
    const registry = hookRegistry();
    const changes = async (change: () => unknown) => {
      const before = registry.revision;
      await change();
      return registry.revision !== before;
    };
    class EntryClass {}

    expect(await changes(() => registry.registerHooks(false, record('server', 0)))).toBe(true);
    expect(await changes(() => registry.registerHooks(false))).toBe(false);
    expect(await changes(() => registry.registerHooks(EntryClass, record('entry', 0)))).toBe(false);
    expect(await changes(() => registry.getFlowHooks('tools:call-tool'))).toBe(false);

    const release = registry.holdHooksOf('desk');
    const held = record('desk', 0, ownedBy('desk'));
    expect(await changes(() => registry.registerHooks(false, held))).toBe(false);
    const ofDesk = registry.getHooks().filter((hook) => hook.metadata === held.metadata);
    expect(await changes(() => registry.removeHooks(ofDesk))).toBe(false);
    release();
    expect(await changes(() => registry.removeHooks(registry.getClsHooks(EntryClass)))).toBe(false);
    expect(await changes(() => registry.removeHooks(registry.getHooks()))).toBe(true);
  });

  describe('while an app loads after startup', () => {
    async function withTwoLoading() {
      const registry = hookRegistry();
      const release = { desk: registry.holdHooksOf('desk'), shop: registry.holdHooksOf('shop') };
      await registry.registerHooks(
        false,
        record('server', 0),
        record('desk', 1, { ...ownedBy('desk'), appliesTo: 'all-apps' }),
        record('shop', 2, { ...ownedBy('shop'), appliesTo: 'uncovered-apps' }),
      );
      return { registry, release };
    }

    it('gives its hooks to no flow until it is loaded', async () => {
      const { registry, release } = await withTwoLoading();
      const served = () => [
        methods(registry.getFlowHooks('tools:call-tool')),
        methods(registry.getFlowStageHooks('tools:call-tool', 'execute')),
        methods(registry.getFlowHooksForOwner('tools:call-tool', 'bank')),
        methods(registry.getFlowHooksForOwner('tools:call-tool', 'desk')),
      ];

      expect(served()).toEqual(Array(4).fill(['server']));
      expect(methods(registry.getHooks())).toEqual(['server', 'desk', 'shop']);
      release.desk();
      expect(served()).toEqual(Array(4).fill(['server', 'desk']));
      release.shop();
      expect(served()).toEqual(Array(4).fill(['server', 'desk', 'shop']));
    });

    it('shows them to the checks: those of one app, or of every app', async () => {
      const { registry, release } = await withTwoLoading();
      const shown = (appId?: string) =>
        methods(registry.withHeldHooks(appId).getFlowHooksForOwner('tools:call-tool', 'bank'));

      expect(shown('desk')).toEqual(['server', 'desk']);
      expect(shown('shop')).toEqual(['server', 'shop']);
      expect(shown()).toEqual(['server', 'desk', 'shop']);
      expect(hookRunsOf(registry.withHeldHooks()).map((run) => run.map((hook) => hook.method))).toEqual([
        ['server', 'desk', 'shop'],
      ]);
      release.desk();
      expect(shown('shop')).toEqual(['server', 'desk', 'shop']);
    });

    it('holds them until each load of the app ended', async () => {
      const { registry, release } = await withTwoLoading();
      const releaseSecond = registry.holdHooksOf('desk');

      release.desk();
      release.desk();
      expect(methods(registry.getFlowHooks('tools:call-tool'))).toEqual(['server']);
      releaseSecond();
      expect(methods(registry.getFlowHooks('tools:call-tool'))).toEqual(['server', 'desk']);
    });
  });

  it('lists and removes each hook of its own, also where several are on one method', async () => {
    const registry = hookRegistry();
    const first = record('both', 0);
    const second = { ...first, metadata: { ...first.metadata, type: 'did' as const } };
    const onFields = ['one', 'two'].map((field) => ({
      ...record(field, 0),
      provide: undefined as unknown as HookType,
    }));
    await registry.registerHooks(false, first, second, ...onFields);

    expect(methods(registry.getHooks())).toEqual(['both', 'both', 'one', 'two']);

    registry.removeHooks(registry.getHooks().filter((hook) => hook.metadata.type === 'did'));
    expect(registry.getHooks().map((hook) => `${hook.metadata.type} ${hook.metadata.method}`)).toEqual([
      'will both',
      'will one',
      'will two',
    ]);
    expect([...registry.recordsByCls.values()].flat()).toEqual([first, ...onFields]);

    registry.removeHooks(registry.getHooks());
    expect(registry.getHooks()).toEqual([]);
    expect(registry.getFlowHooks('tools:call-tool')).toEqual([]);
  });

  it('serves inherited hooks in priority order, after its own hooks of the same priority', async () => {
    const parent = hookRegistry();
    const owner = { kind: 'app' as const, id: 'desk', ref: Symbol('desk') };
    await parent.registerHooks(false, record('parent-0', 0, { owner }), record('parent-10', 10, { owner }));
    const child = hookRegistry();
    await child.registerHooks(false, record('own-0', 0), record('own-20', 20));
    child.inheritFrom(parent, 'desk');

    expect(methods(child.getFlowHooksForOwner('tools:call-tool', 'agent'))).toEqual([
      'own-0',
      'parent-0',
      'parent-10',
      'own-20',
    ]);
  });

  it("serves the parent's server hooks, not its app hooks, for a name no entry has", async () => {
    const parent = hookRegistry();
    const owner = { kind: 'app' as const, id: 'desk', ref: Symbol('desk') };
    await parent.registerHooks(false, record('parent-app', 0, { owner }), record('parent-server', 1));
    const child = hookRegistry();
    const agentOwner = { kind: 'agent' as const, id: 'agent', ref: Symbol('agent') };
    await child.registerHooks(false, record('own-agent', 0, { owner: agentOwner }), record('own-server', 2));
    child.inheritFrom(parent, 'desk');

    expect(methods(child.getFlowHooksForOwner('tools:call-tool', UNKNOWN_ENTRY_OWNER))).toEqual([
      'parent-server',
      'own-server',
    ]);
    expect(methods(child.getFlowHooksForOwner('tools:call-tool', 'agent'))).toEqual([
      'own-agent',
      'parent-app',
      'parent-server',
      'own-server',
    ]);
  });
});
