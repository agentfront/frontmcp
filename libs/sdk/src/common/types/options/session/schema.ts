// common/types/options/session/schema.ts
// Zod schema for session configuration

import { internalZ as z } from '@frontmcp/lazy-zod';

import { aiPlatformTypeSchema } from '../../auth/session.types';

/**
 * Zod schema for platform mapping entry.
 * Note: RegExp cannot be validated by zod, so we use passthrough for pattern.
 */
export const platformMappingEntrySchema = z.object({
  pattern: z.union([z.string(), z.instanceof(RegExp)]),
  platform: aiPlatformTypeSchema,
});

/**
 * Zod schema for platform detection configuration.
 */
export const platformDetectionConfigSchema = z.object({
  mappings: z.array(platformMappingEntrySchema).optional(),
  customOnly: z.boolean().optional().default(false),
});

/**
 * Platform mapping entry type.
 */
export type PlatformMappingEntry = z.infer<typeof platformMappingEntrySchema>;

/**
 * Platform detection config type.
 */
export type PlatformDetectionConfig = z.infer<typeof platformDetectionConfigSchema>;
