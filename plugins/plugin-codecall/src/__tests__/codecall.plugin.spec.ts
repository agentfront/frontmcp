// file: plugins/plugin-codecall/src/__tests__/codecall.plugin.spec.ts

import { type ProviderType, type ScopeEntry } from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';
import { type CodeCallMode, type CodeCallPluginOptionsInput } from '../codecall.types';
import CodeCallConfig from '../providers/code-call.config';
import { ToolSearchService } from '../services';
import { AuditLoggerService } from '../services/audit-logger.service';
import EnclaveService from '../services/enclave.service';
import { ExecuteTool, SearchTool } from '../tools';

type ValueProvider = Extract<ProviderType, { useValue: unknown }>;
type FactoryProvider = Extract<ProviderType, { useFactory: unknown }>;

/** A CodeCall meta-tool as the plugin registers it: owned by the plugin, from one of CodeCall's tool classes. */
function metaTool(name: string) {
  return {
    name,
    fullName: name,
    owner: { kind: 'plugin', id: 'codecall' },
    record: { provide: name === 'codecall.execute' ? ExecuteTool : SearchTool },
  };
}

describe('CodeCallPlugin', () => {
  describe('constructor', () => {
    it('should initialize with default options', () => {
      const plugin = new CodeCallPlugin();
      expect(plugin.options.mode).toBe('codecall_only');
      expect(plugin.options.topK).toBe(8);
    });

    it('should initialize with custom options', () => {
      const plugin = new CodeCallPlugin({
        mode: 'codecall_opt_in',
        topK: 15,
      });
      expect(plugin.options.mode).toBe('codecall_opt_in');
      expect(plugin.options.topK).toBe(15);
    });
  });

  describe('dynamicProviders', () => {
    it('should return array of providers', () => {
      const providers = CodeCallPlugin.dynamicProviders({});
      expect(providers.map((p) => p.name)).toEqual([
        'codecall:config',
        'codecall:enclave',
        'codecall:audit-logger',
        'codecall:tool-search',
        'codecall:runs',
        'codecall:kept-values',
      ]);
    });

    it.each([
      ['redis', { type: 'redis', redis: { url: 'redis://127.0.0.1:6379' } }, "{ type: 'redis' }"],
      ['sqlite', { type: 'sqlite', sqlite: { path: '/var/lib/app/runs.sqlite' } }, "{ type: 'sqlite' }"],
      ['memory', { type: 'memory' }, undefined],
    ] as const)(
      'names a runs.storage and a keep.storage on %s among the stores a browser refuses',
      (_, storage, type) => {
        expect(CodeCallPlugin.browserStores({ runs: { storage }, keep: { storage } })).toEqual([
          {
            plugin: 'CodeCallPlugin',
            option: type && `runs.storage: ${type}`,
            memory: "runs.storage: { type: 'memory' }",
          },
          {
            plugin: 'CodeCallPlugin',
            option: type && `keep.storage: ${type}`,
            memory: "keep.storage: { type: 'memory' }",
          },
        ]);
      },
    );

    it('names no store a browser refuses with runs.enabled and keep.enabled false', () => {
      expect(CodeCallPlugin.browserStores({ runs: { enabled: false }, keep: { enabled: false } })).toEqual([]);
    });

    it('names a budgets.storage on Redis among the stores a browser refuses, and registers its store', () => {
      const budgets = {
        limits: [{ name: 'calls', counts: 'toolCalls' as const, limit: 10, windowSeconds: 60 }],
        storage: { type: 'redis' as const, redis: { url: 'redis://127.0.0.1:6379' } },
      };

      expect(CodeCallPlugin.browserStores({ runs: { enabled: false }, keep: { enabled: false }, budgets })).toEqual([
        {
          plugin: 'CodeCallPlugin',
          option: "budgets.storage: { type: 'redis' }",
          memory: "budgets.storage: { type: 'memory' }",
        },
      ]);
      expect(CodeCallPlugin.dynamicProviders({ budgets }).map((provider) => provider.name)).toContain(
        'codecall:budgets',
      );
    });

    it('names a review.storage on Redis among the stores a browser refuses, and registers the approvals store', () => {
      const review = { storage: { type: 'redis' as const, redis: { url: 'redis://127.0.0.1:6379' } } };

      expect(CodeCallPlugin.browserStores({ runs: { enabled: false }, keep: { enabled: false }, review })).toEqual([
        {
          plugin: 'CodeCallPlugin',
          option: "review.storage: { type: 'redis' }",
          memory: "review.storage: { type: 'memory' }",
        },
      ]);
      expect(CodeCallPlugin.dynamicProviders({ review }).map((provider) => provider.name)).toEqual(
        expect.arrayContaining(['codecall:review', 'codecall:approvals']),
      );
    });

    describe('when the server starts', () => {
      const SECRETS = ['MCP_CODECALL_SECRET', 'MCP_SESSION_SECRET', 'MCP_SERVER_SECRET'];
      const before = SECRETS.map((name) => process.env[name]);
      const limits = [{ name: 'calls', counts: 'toolCalls' as const, limit: 10, windowSeconds: 60 }];
      /** What the stores of approvals and budgets log as a warning. */
      const warningsOf = async (options: CodeCallPluginOptionsInput) => {
        const warnings: string[] = [];
        const logger = { warn: (message: string) => void warnings.push(message) };
        const scope = { metadata: { info: { name: 'desk' } } };
        for (const provider of CodeCallPlugin.dynamicProviders(options)) {
          if (!['codecall:approvals', 'codecall:budgets'].includes(String(provider.name))) continue;
          await (provider as FactoryProvider).useFactory(logger as never, scope as never);
        }
        return warnings;
      };

      beforeEach(() => SECRETS.forEach((name) => delete process.env[name]));
      afterAll(() =>
        SECRETS.forEach((name, index) => {
          if (before[index] === undefined) delete process.env[name];
          else process.env[name] = before[index];
        }),
      );

      it('warns about approvals and budgets in Cloudflare KV, not in memory', async () => {
        process.env['MCP_CODECALL_SECRET'] = 'spec-secret';
        const optionsIn = (type: 'cloudflare-kv' | 'memory') => ({
          review: { storage: { type } },
          budgets: { limits, storage: { type } },
        });

        expect(await warningsOf(optionsIn('memory'))).toEqual([]);
        const [review, ...budgets] = await warningsOf(optionsIn('cloudflare-kv'));
        expect(review).toContain('review.storage is Cloudflare KV');
        expect(review).not.toContain('budgets');
        expect(budgets).toEqual([
          expect.stringMatching(/budgets\.storage is Cloudflare KV.* budgets refuse every call/),
        ]);
      });

      it.each([
        ['review.storage', { review: { storage: { type: 'cloudflare-kv' as const } } }],
        ['budgets.storage', { budgets: { limits, storage: { type: 'cloudflare-kv' as const } } }],
        [
          'review.storage',
          {
            review: { storage: { type: 'cloudflare-kv' as const } },
            budgets: { limits, storage: { type: 'cloudflare-kv' as const } },
          },
        ],
      ])('warns once about the answers %s keeps when no secret is set', async (option, options) => {
        const withoutSecret = (await warningsOf(options)).filter((text) => text.includes('no MCP_CODECALL_SECRET'));

        expect(withoutSecret).toEqual([
          expect.stringContaining(`the answers ${option} keeps of calls a person approved are stored under a secret`),
        ]);
        process.env['MCP_SERVER_SECRET'] = 'spec-secret';
        expect((await warningsOf(options)).filter((text) => text.includes('no MCP_CODECALL_SECRET'))).toEqual([]);
      });
    });

    it('registers no run store with runs.enabled false', () => {
      const providers = CodeCallPlugin.dynamicProviders({ runs: { enabled: false } });
      expect(providers.map((p) => p.name)).not.toContain('codecall:runs');
    });

    it('registers no kept-value store with keep.enabled false', () => {
      const providers = CodeCallPlugin.dynamicProviders({ keep: { enabled: false } });
      expect(providers.map((p) => p.name)).not.toContain('codecall:kept-values');
    });

    it('should include codecall:config provider', () => {
      const providers = CodeCallPlugin.dynamicProviders({});
      const configProvider = providers.find((p) => p.name === 'codecall:config') as ValueProvider | undefined;
      expect(configProvider).toBeDefined();
      expect(configProvider?.provide).toBe(CodeCallConfig);
      expect(configProvider?.useValue).toBeInstanceOf(CodeCallConfig);
    });

    it('resolves vm.maxToolCalls as the tool-call budget of the config it provides', () => {
      const providers = CodeCallPlugin.dynamicProviders({ vm: { preset: 'secure', maxToolCalls: 40 } });
      const config = (providers.find((p) => p.name === 'codecall:config') as ValueProvider).useValue as CodeCallConfig;

      expect(config.getAll().resolvedVm).toMatchObject({ runtime: 'node-vm', maxToolCalls: 40 });
    });

    it('accepts the interpreter runtime in plugin setup', () => {
      const options = { vm: { preset: 'secure', runtime: 'interpreter' } } as const;

      const providers = CodeCallPlugin.dynamicProviders(options);
      const config = (providers.find((p) => p.name === 'codecall:config') as ValueProvider).useValue as CodeCallConfig;
      expect(config.getAll().resolvedVm.runtime).toBe('interpreter');
      expect(() => CodeCallPlugin.dynamicTools(options)).not.toThrow();
    });

    it('refuses, when the plugin starts, an interpreter budget without the interpreter', () => {
      expect(() => CodeCallPlugin.dynamicProviders({ vm: { preset: 'secure', maxInterpreterSteps: 1000 } })).toThrow(
        "vm.maxInterpreterSteps applies only to vm.runtime 'interpreter'",
      );
    });

    it('should include codecall:audit-logger provider', () => {
      const providers = CodeCallPlugin.dynamicProviders({});
      const auditProvider = providers.find((p) => p.name === 'codecall:audit-logger') as FactoryProvider | undefined;
      expect(auditProvider).toBeDefined();
      expect(auditProvider?.provide).toBe(AuditLoggerService);
      expect(typeof auditProvider?.useFactory).toBe('function');
      expect(typeof auditProvider?.inject).toBe('function');
    });

    it('subscribes the audit logger to the scope logger', () => {
      const providers = CodeCallPlugin.dynamicProviders({});
      const auditProvider = providers.find((p) => p.name === 'codecall:audit-logger') as FactoryProvider | undefined;

      const info = jest.fn();
      const child = jest.fn(() => ({ info }));
      const audit = auditProvider?.useFactory?.({ logger: { child } } as never) as AuditLoggerService;

      expect(child).toHaveBeenCalledWith('codecall:audit');

      audit.logSecurityAccessDenied('exec_test', 'system:wipeConfig', 'blocked namespace');

      expect(info).toHaveBeenCalledWith('codecall:security:access-denied', {
        executionId: 'exec_test',
        blocked: 'system:wipeConfig',
        reason: 'blocked namespace',
      });
    });

    it('never puts script source or tool arguments in a log line', () => {
      const providers = CodeCallPlugin.dynamicProviders({});
      const auditProvider = providers.find((p) => p.name === 'codecall:audit-logger') as FactoryProvider | undefined;

      const info = jest.fn();
      const audit = auditProvider?.useFactory?.({
        logger: { child: () => ({ info }) },
      } as never) as AuditLoggerService;

      const secret = 'const apiKey = "sk-live-do-not-log-me";';
      audit.logExecutionStart('exec_test', secret);

      const [, fields] = info.mock.calls[0] as [string, Record<string, unknown>];
      expect(JSON.stringify(fields)).not.toContain('sk-live-do-not-log-me');
      expect(fields).toMatchObject({ scriptLength: secret.length });
    });

    it('should include codecall:enclave provider', () => {
      const providers = CodeCallPlugin.dynamicProviders({});
      const enclaveProvider = providers.find((p) => p.name === 'codecall:enclave') as FactoryProvider | undefined;
      expect(enclaveProvider).toBeDefined();
      expect(enclaveProvider?.provide).toBe(EnclaveService);
      expect(typeof enclaveProvider?.useFactory).toBe('function');
      expect(typeof enclaveProvider?.inject).toBe('function');
    });

    it('should include codecall:tool-search provider', () => {
      const providers = CodeCallPlugin.dynamicProviders({});
      const searchProvider = providers.find((p) => p.name === 'codecall:tool-search') as FactoryProvider | undefined;
      expect(searchProvider).toBeDefined();
      expect(searchProvider?.provide).toBe(ToolSearchService);
      expect(typeof searchProvider?.useFactory).toBe('function');
    });

    it('should create EnclaveService using factory', async () => {
      const providers = CodeCallPlugin.dynamicProviders({});
      const enclaveProvider = providers.find((p) => p.name === 'codecall:enclave') as FactoryProvider | undefined;
      const config = new CodeCallConfig({});
      const child = jest.fn().mockReturnValue({ info: jest.fn() });
      const service = await enclaveProvider?.useFactory?.(config, { logger: { child } });
      expect(service).toBeInstanceOf(EnclaveService);
      expect(child).toHaveBeenCalledWith('CodeCall:script');
    });

    it('should create ToolSearchService using factory', async () => {
      const providers = CodeCallPlugin.dynamicProviders({});
      const searchProvider = providers.find((p) => p.name === 'codecall:tool-search') as FactoryProvider | undefined;
      const mockScope = {
        tools: {
          list: () => [],
          subscribe: () => () => {},
        },
      } as unknown as ScopeEntry;
      const service = await searchProvider?.useFactory?.(mockScope);
      expect(service).toBeInstanceOf(ToolSearchService);
    });

    it('should pass embedding options to ToolSearchService', async () => {
      const options = {
        embedding: {
          strategy: 'ml' as const,
          modelName: 'custom/model',
        },
        mode: 'codecall_opt_in' as const,
      };
      const providers = CodeCallPlugin.dynamicProviders(options);
      const searchProvider = providers.find((p) => p.name === 'codecall:tool-search') as FactoryProvider | undefined;

      expect(searchProvider).toBeDefined();
      // The factory function should be callable
      expect(typeof searchProvider?.useFactory).toBe('function');
    });
  });

  describe('adjustListTools hook', () => {
    let plugin: CodeCallPlugin;
    let mockLogger: { verbose: jest.Mock; info: jest.Mock; warn: jest.Mock; error: jest.Mock; child: jest.Mock };

    const createMockFlowCtx = (
      tools: Array<{
        tool: { name?: string; fullName?: string; metadata?: any; owner?: { kind: string; id: string } };
      }>,
    ) => {
      let resolvedTools = tools;
      return {
        state: {
          resolvedTools,
          set: (key: string, value: any) => {
            if (key === 'resolvedTools') {
              resolvedTools = value;
            }
          },
        },
        get resolvedToolsAfter() {
          return resolvedTools;
        },
      } as any;
    };

    const createPluginWithLogger = (options: CodeCallPluginOptionsInput = { mode: 'codecall_only' }) => {
      const p = new CodeCallPlugin(options);
      jest.spyOn(p, 'get').mockReturnValue({ child: () => mockLogger } as unknown as never);
      return p;
    };

    beforeEach(() => {
      mockLogger = {
        verbose: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        child: jest.fn().mockReturnThis(),
      };
      plugin = createPluginWithLogger({ mode: 'codecall_only' });
    });

    it('should return early when no tools present', async () => {
      const flowCtx = createMockFlowCtx([]);
      await plugin.adjustListTools(flowCtx);
      expect(mockLogger.verbose).toHaveBeenCalledWith('adjustListTools: no tools to filter, returning early');
    });

    it('should return early when resolvedTools is undefined', async () => {
      const flowCtx = {
        state: {
          resolvedTools: undefined,
          set: jest.fn(),
        },
      } as any;
      await plugin.adjustListTools(flowCtx);
      expect(mockLogger.verbose).toHaveBeenCalledWith('adjustListTools: no tools to filter, returning early');
    });

    it('should always show codecall: meta-tools in codecall_only mode', async () => {
      plugin = createPluginWithLogger({ mode: 'codecall_only' });
      const flowCtx = createMockFlowCtx([
        { tool: metaTool('codecall.search') },
        { tool: metaTool('codecall.describe') },
        { tool: { name: 'other:tool' } },
      ]);

      await plugin.adjustListTools(flowCtx);

      const filtered = flowCtx.resolvedToolsAfter;
      expect(filtered).toHaveLength(2);
      expect(filtered.map((t: any) => t.tool.name)).toContain('codecall.search');
      expect(filtered.map((t: any) => t.tool.name)).toContain('codecall.describe');
    });

    it('hides an app tool named with the codecall. prefix in codecall_only mode', async () => {
      plugin = createPluginWithLogger({ mode: 'codecall_only' });
      const flowCtx = createMockFlowCtx([
        { tool: metaTool('codecall.search') },
        { tool: { name: 'codecall.export', fullName: 'crm.codecall.export', owner: { kind: 'app', id: 'crm' } } },
      ]);

      await plugin.adjustListTools(flowCtx);

      expect(flowCtx.resolvedToolsAfter.map((t: any) => t.tool.name)).toEqual(['codecall.search']);
    });

    it('should show tools with visibleInListTools=true in codecall_only mode', async () => {
      plugin = createPluginWithLogger({ mode: 'codecall_only' });
      const flowCtx = createMockFlowCtx([
        { tool: { name: 'visible:tool', metadata: { codecall: { visibleInListTools: true } } } },
        { tool: { name: 'hidden:tool', metadata: { codecall: { visibleInListTools: false } } } },
        { tool: { name: 'default:tool', metadata: {} } },
      ]);

      await plugin.adjustListTools(flowCtx);

      const filtered = flowCtx.resolvedToolsAfter;
      expect(filtered).toHaveLength(1);
      expect(filtered[0].tool.name).toBe('visible:tool');
    });

    it('should show all tools in codecall_opt_in mode', async () => {
      plugin = createPluginWithLogger({ mode: 'codecall_opt_in' });
      const flowCtx = createMockFlowCtx([
        { tool: { name: 'tool1' } },
        { tool: { name: 'tool2' } },
        { tool: metaTool('codecall.search') },
      ]);

      await plugin.adjustListTools(flowCtx);

      const filtered = flowCtx.resolvedToolsAfter;
      expect(filtered).toHaveLength(3);
    });

    it('should hide tools with visibleInListTools=false in codecall_opt_in mode', async () => {
      plugin = createPluginWithLogger({ mode: 'codecall_opt_in' });
      const flowCtx = createMockFlowCtx([
        { tool: { name: 'hidden:tool', metadata: { codecall: { visibleInListTools: false } } } },
        { tool: { name: 'default:tool', metadata: {} } },
      ]);

      await plugin.adjustListTools(flowCtx);

      expect(flowCtx.resolvedToolsAfter.map((t: any) => t.tool.name)).toEqual(['default:tool']);
    });

    it('should hide tools with visibleInListTools=false in metadata_driven mode', async () => {
      plugin = createPluginWithLogger({ mode: 'metadata_driven' });
      const flowCtx = createMockFlowCtx([
        { tool: { name: 'visible:tool', metadata: { codecall: { visibleInListTools: true } } } },
        { tool: { name: 'hidden:tool', metadata: { codecall: { visibleInListTools: false } } } },
        { tool: { name: 'default:tool', metadata: {} } },
      ]);

      await plugin.adjustListTools(flowCtx);

      const filtered = flowCtx.resolvedToolsAfter;
      expect(filtered).toHaveLength(2);
      expect(filtered.map((t: any) => t.tool.name)).toContain('visible:tool');
      expect(filtered.map((t: any) => t.tool.name)).toContain('default:tool');
      expect(filtered.map((t: any) => t.tool.name)).not.toContain('hidden:tool');
    });

    it('should show tools by default in metadata_driven mode', async () => {
      plugin = createPluginWithLogger({ mode: 'metadata_driven' });
      const flowCtx = createMockFlowCtx([
        { tool: { name: 'tool-no-metadata' } },
        { tool: { name: 'tool-empty-metadata', metadata: {} } },
        { tool: { name: 'tool-empty-codecall', metadata: { codecall: {} } } },
      ]);

      await plugin.adjustListTools(flowCtx);

      const filtered = flowCtx.resolvedToolsAfter;
      expect(filtered).toHaveLength(3);
    });

    it('should handle tools with fullName instead of name', async () => {
      plugin = createPluginWithLogger({ mode: 'codecall_only' });
      const flowCtx = createMockFlowCtx([
        { tool: { ...metaTool('codecall.execute'), name: undefined } },
        { tool: { fullName: 'other:tool' } },
      ]);

      await plugin.adjustListTools(flowCtx);

      const filtered = flowCtx.resolvedToolsAfter;
      expect(filtered).toHaveLength(1);
      expect(filtered[0].tool.fullName).toBe('codecall.execute');
    });

    it('should log before and after tool counts', async () => {
      plugin = createPluginWithLogger({ mode: 'codecall_only' });
      const flowCtx = createMockFlowCtx([{ tool: metaTool('codecall.search') }, { tool: { name: 'other:tool' } }]);

      await plugin.adjustListTools(flowCtx);

      expect(mockLogger.verbose).toHaveBeenCalledWith('adjustListTools: tools before filter', { count: 2 });
      expect(mockLogger.verbose).toHaveBeenCalledWith('adjustListTools: tools after filter', { count: 1 });
    });

    it('should handle unknown mode by showing all tools (fail-open)', async () => {
      plugin = createPluginWithLogger({});
      // Force an unknown mode via private property
      (plugin as any).options.mode = 'unknown_mode' as CodeCallMode;

      const flowCtx = createMockFlowCtx([{ tool: { name: 'tool1' } }, { tool: { name: 'tool2' } }]);

      await plugin.adjustListTools(flowCtx);

      const filtered = flowCtx.resolvedToolsAfter;
      expect(filtered).toHaveLength(2);
    });
  });

  describe('multi-app scoping with appIds', () => {
    let mockLogger: { verbose: jest.Mock; info: jest.Mock; warn: jest.Mock; error: jest.Mock; child: jest.Mock };

    const createMockFlowCtx = (tools: Array<{ tool: Record<string, unknown> }>) => {
      let resolvedTools = tools;
      return {
        state: {
          resolvedTools,
          set: (key: string, value: any) => {
            if (key === 'resolvedTools') {
              resolvedTools = value;
            }
          },
        },
        get resolvedToolsAfter() {
          return resolvedTools;
        },
      } as any;
    };

    const createPluginWithLogger = (options: CodeCallPluginOptionsInput = {}) => {
      const p = new CodeCallPlugin(options);
      jest.spyOn(p, 'get').mockReturnValue({ child: () => mockLogger } as unknown as never);
      return p;
    };

    beforeEach(() => {
      mockLogger = {
        verbose: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        child: jest.fn().mockReturnThis(),
      };
    });

    it('should accept appIds option', () => {
      const plugin = new CodeCallPlugin({ appIds: ['ecommerce'] });
      expect(plugin.options.appIds).toEqual(['ecommerce']);
    });

    it('without appIds: codecall_only hides ALL non-codecall tools (root-level = all apps)', async () => {
      const plugin = createPluginWithLogger({ mode: 'codecall_only' });
      const flowCtx = createMockFlowCtx([
        { tool: metaTool('codecall.search') },
        { tool: { name: 'add', owner: { kind: 'app', id: 'calc' } } },
        { tool: { name: 'get_products', owner: { kind: 'app', id: 'ecommerce' } } },
      ]);

      await plugin.adjustListTools(flowCtx);

      const names = flowCtx.resolvedToolsAfter.map((t: any) => t.tool.name);
      expect(names).toEqual(['codecall.search']);
    });

    it('with appIds: only hides tools from managed apps, others remain visible', async () => {
      const plugin = createPluginWithLogger({ mode: 'codecall_only', appIds: ['ecommerce'] });
      const flowCtx = createMockFlowCtx([
        { tool: metaTool('codecall.search') },
        { tool: metaTool('codecall.execute') },
        { tool: { name: 'add', owner: { kind: 'app', id: 'calc' } } },
        { tool: { name: 'get_products', owner: { kind: 'app', id: 'ecommerce' } } },
        { tool: { name: 'post_checkout', owner: { kind: 'app', id: 'ecommerce' } } },
      ]);

      await plugin.adjustListTools(flowCtx);

      const names = flowCtx.resolvedToolsAfter.map((t: any) => t.tool.name);
      // Calc app tools remain visible, ecommerce tools hidden, codecall meta-tools visible
      expect(names).toContain('codecall.search');
      expect(names).toContain('codecall.execute');
      expect(names).toContain('add');
      expect(names).not.toContain('get_products');
      expect(names).not.toContain('post_checkout');
    });

    it('with appIds covering multiple apps: hides tools from all managed apps', async () => {
      const plugin = createPluginWithLogger({ mode: 'codecall_only', appIds: ['ecommerce', 'calc'] });
      const flowCtx = createMockFlowCtx([
        { tool: metaTool('codecall.search') },
        { tool: { name: 'add', owner: { kind: 'app', id: 'calc' } } },
        { tool: { name: 'get_products', owner: { kind: 'app', id: 'ecommerce' } } },
        { tool: { name: 'list_users', owner: { kind: 'app', id: 'admin' } } },
      ]);

      await plugin.adjustListTools(flowCtx);

      const names = flowCtx.resolvedToolsAfter.map((t: any) => t.tool.name);
      // Only admin app tools and codecall meta-tools remain
      expect(names).toEqual(['codecall.search', 'list_users']);
    });

    it('with appIds: tools without owner are not hidden', async () => {
      const plugin = createPluginWithLogger({ mode: 'codecall_only', appIds: ['ecommerce'] });
      const flowCtx = createMockFlowCtx([
        { tool: metaTool('codecall.search') },
        { tool: { name: 'orphan_tool' } },
        { tool: { name: 'get_products', owner: { kind: 'app', id: 'ecommerce' } } },
      ]);

      await plugin.adjustListTools(flowCtx);

      const names = flowCtx.resolvedToolsAfter.map((t: any) => t.tool.name);
      // Orphan tool (no owner) stays visible
      expect(names).toContain('codecall.search');
      expect(names).toContain('orphan_tool');
      expect(names).not.toContain('get_products');
    });

    it('with appIds: plugin-owned tools are not hidden by app scoping', async () => {
      const plugin = createPluginWithLogger({ mode: 'codecall_only', appIds: ['ecommerce'] });
      const flowCtx = createMockFlowCtx([
        { tool: metaTool('codecall.search') },
        { tool: { name: 'remember_this', owner: { kind: 'plugin', id: 'remember' } } },
        { tool: { name: 'get_products', owner: { kind: 'app', id: 'ecommerce' } } },
      ]);

      await plugin.adjustListTools(flowCtx);

      const names = flowCtx.resolvedToolsAfter.map((t: any) => t.tool.name);
      // Plugin-owned tools remain visible (owner.kind !== 'app')
      expect(names).toContain('codecall.search');
      expect(names).toContain('remember_this');
      expect(names).not.toContain('get_products');
    });

    it('with empty appIds array: behaves like no appIds (hides all)', async () => {
      const plugin = createPluginWithLogger({ mode: 'codecall_only', appIds: [] });
      const flowCtx = createMockFlowCtx([
        { tool: metaTool('codecall.search') },
        { tool: { name: 'add', owner: { kind: 'app', id: 'calc' } } },
      ]);

      await plugin.adjustListTools(flowCtx);

      const names = flowCtx.resolvedToolsAfter.map((t: any) => t.tool.name);
      expect(names).toEqual(['codecall.search']);
    });

    it('appIds does not affect codecall_opt_in mode (all tools shown)', async () => {
      const plugin = createPluginWithLogger({ mode: 'codecall_opt_in', appIds: ['ecommerce'] });
      const flowCtx = createMockFlowCtx([
        { tool: metaTool('codecall.search') },
        { tool: { name: 'add', owner: { kind: 'app', id: 'calc' } } },
        { tool: { name: 'get_products', owner: { kind: 'app', id: 'ecommerce' } } },
      ]);

      await plugin.adjustListTools(flowCtx);

      const names = flowCtx.resolvedToolsAfter.map((t: any) => t.tool.name);
      expect(names).toHaveLength(3);
    });

    it('appIds does not affect metadata_driven mode', async () => {
      const plugin = createPluginWithLogger({ mode: 'metadata_driven', appIds: ['ecommerce'] });
      const flowCtx = createMockFlowCtx([
        { tool: { name: 'add', owner: { kind: 'app', id: 'calc' } } },
        { tool: { name: 'get_products', owner: { kind: 'app', id: 'ecommerce' } } },
        {
          tool: {
            name: 'hidden',
            owner: { kind: 'app', id: 'ecommerce' },
            metadata: { codecall: { visibleInListTools: false } },
          },
        },
      ]);

      await plugin.adjustListTools(flowCtx);

      const names = flowCtx.resolvedToolsAfter.map((t: any) => t.tool.name);
      // metadata_driven respects metadata, not appIds
      expect(names).toContain('add');
      expect(names).toContain('get_products');
      expect(names).not.toContain('hidden');
    });

    it('with appIds: managed app tools with visibleInListTools=true still shown', async () => {
      const plugin = createPluginWithLogger({ mode: 'codecall_only', appIds: ['ecommerce'] });
      const flowCtx = createMockFlowCtx([
        { tool: metaTool('codecall.search') },
        { tool: { name: 'get_products', owner: { kind: 'app', id: 'ecommerce' } } },
        {
          tool: {
            name: 'featured_products',
            owner: { kind: 'app', id: 'ecommerce' },
            metadata: { codecall: { visibleInListTools: true } },
          },
        },
      ]);

      await plugin.adjustListTools(flowCtx);

      const names = flowCtx.resolvedToolsAfter.map((t: any) => t.tool.name);
      // featured_products stays visible because visibleInListTools=true overrides appIds hiding
      expect(names).toContain('codecall.search');
      expect(names).toContain('featured_products');
      expect(names).not.toContain('get_products');
    });
  });

  describe('private methods', () => {
    let plugin: CodeCallPlugin;

    beforeEach(() => {
      plugin = new CodeCallPlugin();
    });

    describe('isCodeCallTool', () => {
      it("is true for a tool the plugin registered from one of CodeCall's tool classes", () => {
        expect((plugin as any).isCodeCallTool(metaTool('codecall.search'))).toBe(true);
        expect((plugin as any).isCodeCallTool(metaTool('codecall.execute'))).toBe(true);
      });

      it('is false for an app tool named with the codecall. prefix', () => {
        const lookalike = {
          name: 'codecall.export',
          fullName: 'crm.codecall.export',
          owner: { kind: 'app', id: 'crm' },
        };
        expect((plugin as any).isCodeCallTool(lookalike)).toBe(false);
        expect((plugin as any).isCodeCallTool({ ...lookalike, record: { provide: class Export {} } })).toBe(false);
      });

      it("is false for an app tool built from one of CodeCall's tool classes", () => {
        expect(
          (plugin as any).isCodeCallTool({ ...metaTool('codecall.search'), owner: { kind: 'app', id: 'crm' } }),
        ).toBe(false);
      });

      it('is false, without throwing, for an entry with no owner or record', () => {
        expect((plugin as any).isCodeCallTool({})).toBe(false);
        expect((plugin as any).isCodeCallTool({ name: 42, fullName: null })).toBe(false);
      });
    });

    describe('getCodeCallMetadata', () => {
      it('should extract codecall metadata', () => {
        const metadata = (plugin as any).getCodeCallMetadata({
          metadata: { codecall: { visibleInListTools: true } },
        });
        expect(metadata).toEqual({ visibleInListTools: true });
      });

      it('should return undefined when no codecall metadata', () => {
        const metadata = (plugin as any).getCodeCallMetadata({ metadata: {} });
        expect(metadata).toBeUndefined();
      });

      it('should return undefined when no metadata', () => {
        const metadata = (plugin as any).getCodeCallMetadata({});
        expect(metadata).toBeUndefined();
      });
    });

    describe('shouldShowInListTools', () => {
      it('should always show codecall tools regardless of mode', () => {
        const codecallTool = metaTool('codecall.invoke');

        expect((plugin as any).shouldShowInListTools(codecallTool, 'codecall_only')).toBe(true);
        expect((plugin as any).shouldShowInListTools(codecallTool, 'codecall_opt_in')).toBe(true);
        expect((plugin as any).shouldShowInListTools(codecallTool, 'metadata_driven')).toBe(true);
      });

      it('should show only explicitly visible tools in codecall_only mode', () => {
        const visibleTool = { name: 'test:tool', metadata: { codecall: { visibleInListTools: true } } };
        const hiddenTool = { name: 'test:tool2', metadata: { codecall: { visibleInListTools: false } } };
        const defaultTool = { name: 'test:tool3' };

        expect((plugin as any).shouldShowInListTools(visibleTool, 'codecall_only')).toBe(true);
        expect((plugin as any).shouldShowInListTools(hiddenTool, 'codecall_only')).toBe(false);
        expect((plugin as any).shouldShowInListTools(defaultTool, 'codecall_only')).toBe(false);
      });

      it('should show all tools in codecall_opt_in mode', () => {
        const anyTool = { name: 'any:tool' };
        expect((plugin as any).shouldShowInListTools(anyTool, 'codecall_opt_in')).toBe(true);
      });

      it('should hide explicitly hidden tools in metadata_driven mode', () => {
        const hiddenTool = { name: 'test:tool', metadata: { codecall: { visibleInListTools: false } } };
        expect((plugin as any).shouldShowInListTools(hiddenTool, 'metadata_driven')).toBe(false);
      });

      it('should show tools by default in metadata_driven mode', () => {
        const defaultTool = { name: 'test:tool' };
        const undefinedVisibility = { name: 'test:tool2', metadata: { codecall: {} } };

        expect((plugin as any).shouldShowInListTools(defaultTool, 'metadata_driven')).toBe(true);
        expect((plugin as any).shouldShowInListTools(undefinedVisibility, 'metadata_driven')).toBe(true);
      });
    });
  });
});
