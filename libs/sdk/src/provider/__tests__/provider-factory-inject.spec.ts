/**
 * A factory provider's `inject` names the providers `useFactory` receives, in order: a function that returns the
 * tokens, or the list of tokens itself.
 */
import 'reflect-metadata';

import { ProviderKind } from '@frontmcp/di';

import { ProviderScope, type ProviderType } from '../../common';
import ProviderRegistry from '../provider.registry';
import { normalizeProvider } from '../provider.utils';

abstract class Settings {
  abstract readonly slaHours: number;
}

abstract class DeskConfig {
  abstract readonly slaHours: number | undefined;
}

const SETTINGS: ProviderType = { provide: Settings, name: 'Settings', useValue: { slaHours: 4 } };

async function deskConfigFrom(factory: ProviderType): Promise<DeskConfig> {
  const registry = new ProviderRegistry([SETTINGS, factory]);
  await registry.ready;
  try {
    return registry.get(DeskConfig);
  } finally {
    registry.dispose();
  }
}

describe('a factory provider’s inject', () => {
  it('passes the providers an array of tokens lists', async () => {
    // The list form comes from JavaScript configs: the TypeScript type keeps inject a function until 2.0
    const config = await deskConfigFrom({
      provide: DeskConfig,
      name: 'DeskConfig',
      inject: [Settings] as const,
      useFactory: (settings: Settings) => ({ slaHours: settings.slaHours }),
    } as unknown as ProviderType);

    expect(config.slaHours).toBe(4);
  });

  it('passes the providers a function returns', async () => {
    const config = await deskConfigFrom({
      provide: DeskConfig,
      name: 'DeskConfig',
      inject: () => [Settings] as const,
      useFactory: (settings: Settings) => ({ slaHours: settings.slaHours }),
    });

    expect(config.slaHours).toBe(4);
  });

  it('passes nothing without inject', async () => {
    const config = await deskConfigFrom({
      provide: DeskConfig,
      name: 'DeskConfig',
      useFactory: (settings?: Settings) => ({ slaHours: settings?.slaHours }),
    });

    expect(config.slaHours).toBeUndefined();
  });

  it('records an array as the tokens the factory depends on, for scope checks too', () => {
    const record = normalizeProvider({
      provide: DeskConfig,
      name: 'DeskConfig',
      scope: ProviderScope.CONTEXT,
      inject: [Settings],
      useFactory: (settings: Settings) => ({ slaHours: settings.slaHours }),
    } as unknown as ProviderType);

    expect(record.kind === ProviderKind.FACTORY && record.inject()).toEqual([Settings]);
  });
});
