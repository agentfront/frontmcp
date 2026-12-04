import { type ProviderType } from '@frontmcp/sdk';

/** The desk's settings, as a value provider. */
export abstract class DeskSettings {
  abstract readonly slaHours: number;
}

/** A policy a factory builds from DeskSettings. */
export abstract class SlaPolicy {
  abstract readonly slaHours: number | null;
}

export const deskSettingsProvider: ProviderType = {
  provide: DeskSettings,
  name: 'DeskSettings',
  useValue: { slaHours: 4 },
};

/**
 * A factory whose `inject` lists its tokens as an array, as a JavaScript config may: the factory receives them.
 * The type takes a function that returns the tokens, hence the cast.
 */
export const slaPolicyProvider = {
  provide: SlaPolicy,
  name: 'SlaPolicy',
  inject: [DeskSettings],
  useFactory: (settings?: DeskSettings): SlaPolicy => ({ slaHours: settings?.slaHours ?? null }),
} as unknown as ProviderType;
