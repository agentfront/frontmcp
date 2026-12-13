/** A provider scope other than GLOBAL or CONTEXT is refused when the provider is registered, on every path (BC2-180). */
import 'reflect-metadata';

import {
  App,
  DynamicPlugin,
  FrontMcpProviderTokens,
  LogLevel,
  Plugin,
  ProviderScope,
  type ProviderType,
} from '../../common';
import { InvalidProviderScopeError } from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import ProviderRegistry from '../provider.registry';
import { normalizeProvider } from '../provider.utils';

const REFUSAL =
  "scope is 'global' or 'context'; 'session' and 'request' are removed (BC2-180): use ProviderScope.CONTEXT";
const TOKEN = Symbol('scoped');

class Impl {}

function classWithScope(scope: string) {
  class Scoped {}
  Reflect.defineMetadata(FrontMcpProviderTokens.type, true, Scoped);
  Reflect.defineMetadata(FrontMcpProviderTokens.scope, scope, Scoped);
  return Scoped;
}

const providersWithScope = (scope: string): Array<[string, unknown]> => [
  ['a class', classWithScope(scope)],
  ['a value with a top-level scope', { provide: TOKEN, useValue: {}, scope }],
  ['a factory with metadata.scope', { provide: TOKEN, useFactory: () => ({}), metadata: { name: 'made', scope } }],
  ['a useClass provider', { provide: TOKEN, useClass: Impl, metadata: { name: 'impl', scope } }],
];

function startServer(config: Record<string, unknown>) {
  return FrontMcpInstance.createDirect({
    info: { name: 'provider-scope-refusal', version: '1.0.0' },
    logging: { level: LogLevel.Off },
    apps: [],
    ...config,
  } as never);
}

describe.each(['session', 'request'])("a provider scope of '%s'", (scope) => {
  it.each(providersWithScope(scope))('is refused for %s, naming ProviderScope.CONTEXT', (_kind, provider) => {
    expect(() => normalizeProvider(provider as never)).toThrow(InvalidProviderScopeError);
    expect(() => normalizeProvider(provider as never)).toThrow(REFUSAL);
    expect(() => new ProviderRegistry([provider as never])).toThrow(REFUSAL);
  });

  it('is refused for dynamic providers and injected providers', async () => {
    const registry = new ProviderRegistry([]);
    await registry.ready;

    await expect(registry.addDynamicProviders([{ provide: TOKEN, useValue: {}, scope } as never])).rejects.toThrow(
      REFUSAL,
    );
    expect(() =>
      registry.injectProvider({ provide: TOKEN, value: {}, metadata: { name: 'injected', scope: scope as never } }),
    ).toThrow(REFUSAL);
  });

  it("refuses an app's providers when the app is declared", () => {
    expect(() => {
      @App({ id: 'billing', name: 'Billing', providers: [{ provide: TOKEN, useValue: {}, scope } as never] })
      class BillingApp {}
      return BillingApp;
    }).toThrow(REFUSAL);
  });

  it("refuses to start a server with one in an app's provider metadata or a plugin's dynamic providers", async () => {
    @App({
      id: 'billing',
      name: 'Billing',
      providers: [{ provide: TOKEN, useValue: {}, metadata: { name: 'ledger', scope } } as never],
    })
    class BillingApp {}

    @Plugin({ name: 'ledger' })
    class LedgerPlugin extends DynamicPlugin<Record<string, never>> {
      static override dynamicProviders(): ProviderType[] {
        return [{ provide: TOKEN, useValue: {}, scope } as never];
      }
    }

    await expect(startServer({ apps: [BillingApp] })).rejects.toThrow(REFUSAL);
    await expect(startServer({ plugins: [LedgerPlugin.init({})] })).rejects.toThrow(REFUSAL);
  });
});

describe('a provider without a scope', () => {
  it('is GLOBAL, and CONTEXT is accepted', async () => {
    const registry = new ProviderRegistry([
      { provide: TOKEN, useValue: 1 },
      { provide: Impl, useClass: Impl, scope: ProviderScope.CONTEXT },
    ] as never);
    await registry.ready;

    expect(registry.get(TOKEN)).toBe(1);
    expect(registry.getProviderScope(normalizeProvider({ provide: TOKEN, useValue: 1 }))).toBe(ProviderScope.GLOBAL);
  });
});
