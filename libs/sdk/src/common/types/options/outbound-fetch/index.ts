// common/types/options/outbound-fetch/index.ts
// Barrel export for outbound fetch options

export type { FetchEgressOptionsInterface, OutboundFetchOptionsInterface } from './interfaces';

export { isAddressRule, outboundFetchOptionsSchema } from './schema';

export type { OutboundFetchOptions, OutboundFetchOptionsInput } from './schema';
