import 'reflect-metadata';

import { ToolHook } from '../../index';
import { borrowProviders } from '../../provider/borrow-providers';
import ProviderRegistry from '../../provider/provider.registry';
import { normalizeProvider } from '../../provider/provider.utils';
import { storeNotOpened } from '../../provider/store.provider';
import { hookClassOf } from '../provider-class-hooks';

class Audit {
  @ToolHook.Will('execute')
  record() {
    return undefined;
  }
}

class DetailedAudit extends Audit {
  override record() {
    return undefined;
  }
}

class Meter {
  @ToolHook.Did('execute')
  count() {
    return undefined;
  }
}

class Plain {}

const recordOf = (provider: object) => normalizeProvider({ name: 'audit', ...provider } as never);
const useFactory = () => undefined;

describe('hookClassOf', () => {
  it.each<[string, object, unknown, Function | undefined]>([
    ['its instance', { provide: Audit, useClass: Audit }, new Audit(), Audit],
    ['its instance, of the class that replaces another', { provide: Audit, useClass: Plain }, new Plain(), Plain],
    ['its instance, of a subclass', { provide: Audit, useFactory }, new DetailedAudit(), DetailedAudit],
    ['its instance, under a symbol', { provide: Symbol('audit'), useFactory }, new Audit(), Audit],
    [
      'the class it is provided under, for a store a build does not open',
      { provide: Audit, useFactory },
      storeNotOpened('audit'),
      Audit,
    ],
    ['no class, where it gives no object and promises no hook', { provide: Plain, useFactory }, undefined, undefined],
  ])('is the class of %s', (_name, provider, instance, expected) => {
    expect(hookClassOf(recordOf(provider), { instance })).toBe(expected);
  });

  it.each<[string, object, Function | undefined]>([
    ['useClass names', { provide: Audit, useClass: Meter }, Meter],
    ['a factory is provided under', { provide: Audit, useFactory }, Audit],
    ['nothing names, under a symbol', { provide: Symbol('audit'), useFactory }, undefined],
  ])('is the class that %s, for an instance each run builds', (_name, provider, expected) => {
    expect(hookClassOf(recordOf(provider))).toBe(expected);
  });

  it('reads an instance borrowed from a container as the container declared it', async () => {
    const container = new ProviderRegistry([{ name: 'replaced', provide: Audit, useClass: Plain }]);
    await container.ready;

    const [replaced] = borrowProviders([], container, true).map((item) => normalizeProvider(item as never));

    expect(hookClassOf(replaced, { instance: container.get(Audit) })).toBe(Plain);
    container.dispose();
  });
});
