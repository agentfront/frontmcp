/**
 * Providers added together (a plugin's `dynamicProviders`) are built in dependency order: one that injects a token
 * added with it gets the new provider, even when that one's factory is async and the token already held a default.
 */
import 'reflect-metadata';

import ProviderRegistry from '../provider.registry';

const STORE = Symbol('store');
const SWEEP = Symbol('sweep');

describe('ProviderRegistry.addDynamicProviders', () => {
  it('builds a provider after the async provider it injects, replacing the default that token held', async () => {
    const registry = new ProviderRegistry([{ provide: STORE, useValue: { name: 'default' } }]);
    await registry.ready;

    await registry.addDynamicProviders([
      {
        provide: SWEEP,
        inject: () => [STORE] as const,
        useFactory: (store: { name: string }) => ({ store }),
      },
      {
        provide: STORE,
        inject: () => [] as const,
        useFactory: async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return { name: 'configured' };
        },
      },
    ]);

    expect(registry.get<{ store: { name: string } }>(SWEEP).store.name).toBe('configured');
    expect(registry.get<{ name: string }>(STORE).name).toBe('configured');
  });

  it('keeps the last of two records for one token, and builds its dependents with it', async () => {
    const registry = new ProviderRegistry([]);
    await registry.ready;

    await registry.addDynamicProviders([
      { provide: STORE, useValue: { name: 'default' } },
      {
        provide: SWEEP,
        inject: () => [STORE] as const,
        useFactory: (store: { name: string }) => ({ store }),
      },
      { provide: STORE, useValue: { name: 'configured' } },
    ]);

    expect(registry.get<{ name: string }>(STORE).name).toBe('configured');
    expect(registry.get<{ store: { name: string } }>(SWEEP).store.name).toBe('configured');
  });
});
