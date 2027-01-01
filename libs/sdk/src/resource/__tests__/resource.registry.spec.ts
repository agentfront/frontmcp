import 'reflect-metadata';

import {
  FrontMcpResource as Resource,
  FrontMcpResourceTemplate as ResourceTemplate,
} from '../../common/decorators/resource.decorator';
import ResourceRegistry from '../resource.registry';

// Mock the complex dependencies
const createMockHookRegistry = () => ({
  registerHooks: jest.fn().mockResolvedValue(undefined),
});

const createMockScope = () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
  providers: {
    getHooksRegistry: jest.fn().mockReturnValue(createMockHookRegistry()),
  },
  registryFlows: jest.fn().mockResolvedValue(undefined),
});

const createMockProviderRegistry = () => {
  const mockScope = createMockScope();

  return {
    getActiveScope: jest.fn().mockReturnValue(mockScope),
    get: jest.fn().mockReturnValue(undefined),
    getRegistries: jest.fn().mockReturnValue([]),
    addRegistry: jest.fn(),
  } as any;
};

const createMockOwner = () => ({
  kind: 'app' as const,
  id: 'test-app',
  ref: {} as any,
});

describe('ResourceRegistry', () => {
  describe('Registration', () => {
    it('should register class-based static resource', async () => {
      @Resource({
        name: 'static-resource',
        uri: 'static://uri',
      })
      class StaticResource {
        async execute(uri: string) {
          return { text: 'content' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [StaticResource], createMockOwner());
      await registry.ready;

      const resources = registry.getResources();
      expect(resources).toHaveLength(1);
      expect(resources[0].name).toBe('static-resource');
    });

    it('should register class-based template resource', async () => {
      @ResourceTemplate({
        name: 'template-resource',
        uriTemplate: 'template://{id}',
      })
      class TemplateResource {
        async execute(uri: string, params: Record<string, string>) {
          return { text: 'content' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [TemplateResource], createMockOwner());
      await registry.ready;

      const templates = registry.getResourceTemplates();
      expect(templates).toHaveLength(1);
      expect(templates[0].name).toBe('template-resource');
    });

    it('should handle empty resource list', async () => {
      const registry = new ResourceRegistry(createMockProviderRegistry(), [], createMockOwner());
      await registry.ready;

      expect(registry.getResources()).toHaveLength(0);
      expect(registry.getResourceTemplates()).toHaveLength(0);
    });

    it('should register multiple resources', async () => {
      @Resource({ name: 'res1', uri: 'res1://uri' })
      class Res1 {
        async execute() {
          return { text: '1' };
        }
      }

      @Resource({ name: 'res2', uri: 'res2://uri' })
      class Res2 {
        async execute() {
          return { text: '2' };
        }
      }

      @ResourceTemplate({ name: 'tmpl1', uriTemplate: 'tmpl1://{id}' })
      class Tmpl1 {
        async execute(uri: string, params: Record<string, string>) {
          return { text: 't1' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [Res1, Res2, Tmpl1], createMockOwner());
      await registry.ready;

      expect(registry.getResources()).toHaveLength(2);
      expect(registry.getResourceTemplates()).toHaveLength(1);
    });
  });

  describe('watchUri', () => {
    it('counts the subscribers of a URI apart from those of a prefix', () => {
      const registry = new ResourceRegistry(createMockProviderRegistry(), [], createMockOwner());
      registry.watchUri('board://sum');
      expect([registry.isWatched('board://sum'), registry.isWatched('board://summary')]).toEqual([true, false]);

      registry.watchUri('board://sum', 'prefix');
      expect(registry.isWatched('board://summary')).toBe(true);
      expect(registry.watchedUris()).toEqual(['board://sum']);

      registry.unwatchUri('board://sum');
      expect(registry.isWatched('board://summary')).toBe(true);
      registry.unwatchUri('board://sum', 'prefix');
      expect(registry.isWatched('board://sum')).toBe(false);
    });
  });

  describe('getResources', () => {
    it('should return all static resources', async () => {
      @Resource({ name: 'static1', uri: 'static1://uri' })
      class Static1 {
        async execute() {
          return { text: 's1' };
        }
      }

      @Resource({ name: 'static2', uri: 'static2://uri' })
      class Static2 {
        async execute() {
          return { text: 's2' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [Static1, Static2], createMockOwner());
      await registry.ready;

      const resources = registry.getResources();
      expect(resources).toHaveLength(2);
      expect(resources.map((r) => r.name).sort()).toEqual(['static1', 'static2']);
    });

    it('should exclude templates', async () => {
      @Resource({ name: 'static', uri: 'static://uri' })
      class Static {
        async execute() {
          return { text: 's' };
        }
      }

      @ResourceTemplate({ name: 'template', uriTemplate: 'template://{id}' })
      class Template {
        async execute(uri: string, params: Record<string, string>) {
          return { text: 't' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [Static, Template], createMockOwner());
      await registry.ready;

      const resources = registry.getResources();
      expect(resources).toHaveLength(1);
      expect(resources[0].name).toBe('static');
    });
  });

  describe('getResourceTemplates', () => {
    it('should return all template resources', async () => {
      @ResourceTemplate({ name: 'tmpl1', uriTemplate: 'tmpl1://{id}' })
      class Tmpl1 {
        async execute(uri: string, params: Record<string, string>) {
          return { text: 't1' };
        }
      }

      @ResourceTemplate({ name: 'tmpl2', uriTemplate: 'tmpl2://{id}' })
      class Tmpl2 {
        async execute(uri: string, params: Record<string, string>) {
          return { text: 't2' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [Tmpl1, Tmpl2], createMockOwner());
      await registry.ready;

      const templates = registry.getResourceTemplates();
      expect(templates).toHaveLength(2);
    });

    it('should exclude static resources', async () => {
      @Resource({ name: 'static', uri: 'static://uri' })
      class Static {
        async execute() {
          return { text: 's' };
        }
      }

      @ResourceTemplate({ name: 'template', uriTemplate: 'template://{id}' })
      class Template {
        async execute(uri: string, params: Record<string, string>) {
          return { text: 't' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [Static, Template], createMockOwner());
      await registry.ready;

      const templates = registry.getResourceTemplates();
      expect(templates).toHaveLength(1);
      expect(templates[0].name).toBe('template');
    });
  });

  describe('findByUri', () => {
    it('should find resource by exact URI', async () => {
      @Resource({ name: 'findable', uri: 'findable://exact' })
      class Findable {
        async execute() {
          return { text: 'found' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [Findable], createMockOwner());
      await registry.ready;

      const found = registry.findByUri('findable://exact');
      expect(found).toBeDefined();
      expect(found?.name).toBe('findable');
    });

    it('should return undefined for unknown URI', async () => {
      @Resource({ name: 'existing', uri: 'existing://uri' })
      class Existing {
        async execute() {
          return { text: 'e' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [Existing], createMockOwner());
      await registry.ready;

      const notFound = registry.findByUri('unknown://uri');
      expect(notFound).toBeUndefined();
    });
  });

  describe('matchTemplateByUri', () => {
    it('should match template and extract params', async () => {
      @ResourceTemplate({ name: 'user', uriTemplate: 'users://{userId}' })
      class User {
        async execute(uri: string, params: Record<string, string>) {
          return { text: `user ${params['userId']}` };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [User], createMockOwner());
      await registry.ready;

      const result = registry.matchTemplateByUri('users://123');
      expect(result).toBeDefined();
      expect(result?.params).toEqual({ userId: '123' });
      expect(result?.instance.name).toBe('user');
    });

    it('should return undefined for non-matching URI', async () => {
      @ResourceTemplate({ name: 'user', uriTemplate: 'users://{userId}' })
      class User {
        async execute(uri: string, params: Record<string, string>) {
          return { text: 'user' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [User], createMockOwner());
      await registry.ready;

      const result = registry.matchTemplateByUri('posts://123');
      expect(result).toBeUndefined();
    });
  });

  describe('findResourceForUri', () => {
    it('should find static resource first', async () => {
      @Resource({ name: 'exact', uri: 'exact://match' })
      class Exact {
        async execute() {
          return { text: 'exact' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [Exact], createMockOwner());
      await registry.ready;

      const result = registry.findResourceForUri('exact://match');
      expect(result).toBeDefined();
      expect(result?.instance.name).toBe('exact');
      expect(result?.params).toEqual({});
    });

    it('should fallback to template matching', async () => {
      @ResourceTemplate({ name: 'dynamic', uriTemplate: 'dynamic://{id}' })
      class Dynamic {
        async execute(uri: string, params: Record<string, string>) {
          return { text: 'dynamic' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [Dynamic], createMockOwner());
      await registry.ready;

      const result = registry.findResourceForUri('dynamic://abc');
      expect(result).toBeDefined();
      expect(result?.instance.name).toBe('dynamic');
      expect(result?.params).toEqual({ id: 'abc' });
    });

    it('should return undefined if no match', async () => {
      @Resource({ name: 'only', uri: 'only://uri' })
      class Only {
        async execute() {
          return { text: 'only' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [Only], createMockOwner());
      await registry.ready;

      const result = registry.findResourceForUri('different://uri');
      expect(result).toBeUndefined();
    });

    it('should prefer static over template match', async () => {
      @Resource({ name: 'static', uri: 'items://123' })
      class StaticItem {
        async execute() {
          return { text: 'static' };
        }
      }

      @ResourceTemplate({ name: 'dynamic', uriTemplate: 'items://{id}' })
      class DynamicItem {
        async execute(uri: string, params: Record<string, string>) {
          return { text: 'dynamic' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [StaticItem, DynamicItem], createMockOwner());
      await registry.ready;

      const result = registry.findResourceForUri('items://123');
      expect(result).toBeDefined();
      expect(result?.instance.name).toBe('static');
      expect(result?.params).toEqual({});
    });

    it.each(['items://%31%32%33', 'items://12%33', 'ITEMS://123', 'Items://%31%323'])(
      'finds the static resource under another spelling of its URI: %s',
      async (uri) => {
        @Resource({ name: 'static', uri: 'items://123' })
        class StaticItem {
          async execute() {
            return { text: 'static' };
          }
        }

        @ResourceTemplate({ name: 'dynamic', uriTemplate: 'items://{id}' })
        class DynamicItem {
          async execute(uri: string, params: Record<string, string>) {
            return { text: 'dynamic' };
          }
        }

        const registry = new ResourceRegistry(
          createMockProviderRegistry(),
          [StaticItem, DynamicItem],
          createMockOwner(),
        );
        await registry.ready;

        const result = registry.findResourceForUri(uri);
        expect(result?.instance.name).toBe('static');
        expect(result?.params).toEqual({});
      },
    );

    it('finds a static resource registered with a percent-encoded URI under its decoded spelling', async () => {
      @Resource({ name: 'spaced', uri: 'files://my%20report' })
      class Spaced {
        async execute() {
          return { text: 'report' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [Spaced], createMockOwner());
      await registry.ready;

      expect(registry.findResourceForUri('files://my report')?.instance.name).toBe('spaced');
      expect(registry.findResourceForUri('files://my%20report')?.instance.name).toBe('spaced');
    });

    it('finds a static resource under the longest spelling of its URI, and none under a longer one', async () => {
      const name = '\u20ac'.repeat(50);

      @Resource({ name: 'prices', uri: `x://${name}` })
      class Prices {
        async execute() {
          return { text: 'prices' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [Prices], createMockOwner());
      await registry.ready;

      expect(registry.findResourceForUri(`X://${encodeURIComponent(name)}`)?.instance.name).toBe('prices');
      expect(registry.findResourceForUri(`X://${encodeURIComponent(name)}${'%61'.repeat(1_000)}`)).toBeUndefined();
    });

    it('finds a static resource whose URI has a zero-width character under its encoded spelling', async () => {
      @Resource({ name: 'marked', uri: 'files://\ufeffreport' })
      class Marked {
        async execute() {
          return { text: 'marked' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [Marked], createMockOwner());
      await registry.ready;

      expect(registry.findResourceForUri('files://%EF%BB%BFreport')?.instance.name).toBe('marked');
      expect(registry.findResourceForUri('FILES://report')).toBeUndefined();
    });

    it('keeps an encoded delimiter apart from the delimiter itself', async () => {
      @Resource({ name: 'nested', uri: 'files://host/a/b' })
      class Nested {
        async execute() {
          return { text: 'nested' };
        }
      }

      @Resource({ name: 'slashed', uri: 'files://host/a%2Fb' })
      class Slashed {
        async execute() {
          return { text: 'slashed' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [Nested, Slashed], createMockOwner());
      await registry.ready;

      expect(registry.findResourceForUri('FILES://host/a%2Fb')?.instance.name).toBe('slashed');
      expect(registry.findResourceForUri('files://host/a%2fb')?.instance.name).toBe('slashed');
      expect(registry.findResourceForUri('FILES://host/a/b')?.instance.name).toBe('nested');
      expect(registry.findResourceForUri('files://host/%61/b')?.instance.name).toBe('nested');
    });

    it('finds a static resource whose URI has a character outside ASCII under its encoded spelling', async () => {
      @Resource({ name: 'accented', uri: 'files://caf\u00e9' })
      class Accented {
        async execute() {
          return { text: 'menu' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [Accented], createMockOwner());
      await registry.ready;

      expect(registry.findResourceForUri('files://caf%C3%A9')?.instance.name).toBe('accented');
      expect(registry.findResourceForUri('files://caf%C3')).toBeUndefined();
    });

    it('still matches the template for other values', async () => {
      @Resource({ name: 'static', uri: 'items://123' })
      class StaticItem {
        async execute() {
          return { text: 'static' };
        }
      }

      @ResourceTemplate({ name: 'dynamic', uriTemplate: 'items://{id}' })
      class DynamicItem {
        async execute(uri: string, params: Record<string, string>) {
          return { text: 'dynamic' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [StaticItem, DynamicItem], createMockOwner());
      await registry.ready;

      expect(registry.findResourceForUri('items://%34%35%36')).toMatchObject({
        instance: { name: 'dynamic' },
        params: { id: '456' },
      });
      expect(registry.findResourceForUri('items://124')?.instance.name).toBe('dynamic');
    });
  });

  describe('listAllIndexed', () => {
    it('should return all indexed resources', async () => {
      @Resource({ name: 'res1', uri: 'res1://uri' })
      class Res1 {
        async execute() {
          return { text: '1' };
        }
      }

      @ResourceTemplate({ name: 'tmpl1', uriTemplate: 'tmpl1://{id}' })
      class Tmpl1 {
        async execute(uri: string, params: Record<string, string>) {
          return { text: 't1' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [Res1, Tmpl1], createMockOwner());
      await registry.ready;

      const indexed = registry.listAllIndexed();
      expect(indexed).toHaveLength(2);
    });

    it('should include both static and templates', async () => {
      @Resource({ name: 'static', uri: 'static://uri' })
      class Static {
        async execute() {
          return { text: 's' };
        }
      }

      @ResourceTemplate({ name: 'template', uriTemplate: 'template://{id}' })
      class Template {
        async execute(uri: string, params: Record<string, string>) {
          return { text: 't' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [Static, Template], createMockOwner());
      await registry.ready;

      const indexed = registry.listAllIndexed();
      const names = indexed.map((r) => r.baseName).sort();
      expect(names).toEqual(['static', 'template']);

      const staticRow = indexed.find((r) => !r.isTemplate);
      const templateRow = indexed.find((r) => r.isTemplate);
      expect(staticRow).toBeDefined();
      expect(templateRow).toBeDefined();
    });
  });

  describe('exportResolvedNames', () => {
    it('should export with default snake_case', async () => {
      @Resource({ name: 'myResource', uri: 'my://resource' })
      class MyResource {
        async execute() {
          return { text: 'content' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [MyResource], createMockOwner());
      await registry.ready;

      const exported = registry.exportResolvedNames();
      expect(exported).toHaveLength(1);
      expect(exported[0].name).toBe('my_resource');
    });

    it('should export with kebab-case', async () => {
      @Resource({ name: 'myResource', uri: 'my://resource' })
      class MyResource {
        async execute() {
          return { text: 'content' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [MyResource], createMockOwner());
      await registry.ready;

      const exported = registry.exportResolvedNames({ case: 'kebab' });
      expect(exported).toHaveLength(1);
      expect(exported[0].name).toBe('my-resource');
    });

    it('should handle multiple resources with unique names', async () => {
      @Resource({ name: 'first', uri: 'first://uri' })
      class First {
        async execute() {
          return { text: '1' };
        }
      }

      @Resource({ name: 'second', uri: 'second://uri' })
      class Second {
        async execute() {
          return { text: '2' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [First, Second], createMockOwner());
      await registry.ready;

      const exported = registry.exportResolvedNames();
      expect(exported).toHaveLength(2);
      const names = exported.map((e) => e.name).sort();
      expect(names).toEqual(['first', 'second']);
    });
  });

  describe('hasAny', () => {
    it('should return true when registry has resources', async () => {
      @Resource({ name: 'test', uri: 'test://uri' })
      class Test {
        async execute() {
          return { text: 'test' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [Test], createMockOwner());
      await registry.ready;

      expect(registry.hasAny()).toBe(true);
    });

    it('should return false when registry is empty', async () => {
      const registry = new ResourceRegistry(createMockProviderRegistry(), [], createMockOwner());
      await registry.ready;

      expect(registry.hasAny()).toBe(false);
    });

    it('should return false once a resource registered at runtime is unregistered again', async () => {
      @Resource({ name: 'runtime', uri: 'runtime://uri' })
      class Runtime {
        async execute() {
          return { text: 'runtime' };
        }
      }
      const registry = new ResourceRegistry(createMockProviderRegistry(), [], createMockOwner());
      await registry.ready;
      registry.registerDynamicResource(Runtime);

      expect(registry.unregisterResourceInstance(Runtime)).toBe(true);

      expect(registry.hasAny()).toBe(false);
      expect(registry.findByUri('runtime://uri')).toBeUndefined();
    });
  });

  describe('getInlineResources', () => {
    it('should return locally registered resources', async () => {
      @Resource({ name: 'inline', uri: 'inline://uri' })
      class Inline {
        async execute() {
          return { text: 'inline' };
        }
      }

      const registry = new ResourceRegistry(createMockProviderRegistry(), [Inline], createMockOwner());
      await registry.ready;

      const inline = registry.getInlineResources();
      expect(inline).toHaveLength(1);
      expect(inline[0].name).toBe('inline');
    });
  });
});

describe('a resource URI two remote apps share (#766)', () => {
  function remoteApp(id: string) {
    const listeners: Array<() => void> = [];
    const entry = {
      name: 'config',
      uri: 'config://shared',
      isTemplate: false,
      metadata: {},
      record: {},
      owner: { kind: 'app', id },
    };
    const resources = {
      getResources: () => [entry],
      getResourceTemplates: () => [],
      subscribe: (_options: unknown, listener: () => void) => listeners.push(listener),
    };
    return {
      app: { id, isRemote: true, resources },
      entry,
      refresh: () => listeners.forEach((listener) => listener()),
    };
  }

  it('keeps the first configured app serving it after that app refreshes its capabilities', async () => {
    const desk = remoteApp('desk');
    const billing = remoteApp('billing');
    const providers = createMockProviderRegistry();
    providers.getRegistries.mockImplementation((kind: string) =>
      kind === 'AppRegistry' ? [{ getApps: () => [desk.app, billing.app] }] : [],
    );
    const registry = new ResourceRegistry(providers, [], createMockOwner());
    await registry.ready;

    expect(registry.findByUri('config://shared')).toBe(desk.entry);
    desk.refresh();
    expect(registry.findByUri('config://shared')).toBe(desk.entry);
  });
});
