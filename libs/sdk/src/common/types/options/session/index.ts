// common/types/options/session/index.ts
// Barrel export for session options

export type { SessionMode, PlatformMappingEntryInterface, PlatformDetectionConfigInterface } from './interfaces';

export { platformMappingEntrySchema, platformDetectionConfigSchema } from './schema';

export type { PlatformMappingEntry, PlatformDetectionConfig } from './schema';
