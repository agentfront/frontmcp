// options/schema.ts
// Unified auth options schema combining all modes

import { internalZ as z } from '@frontmcp/lazy-zod';

import type { AuthOptionsInterface } from './interfaces';
import { localAuthSchema, remoteAuthSchema } from './orchestrated.schema';
import { publicAuthOptionsSchema } from './public.schema';
import { staticAuthOptionsSchema } from './static.schema';
import { transparentAuthOptionsSchema } from './transparent.schema';

// ============================================
// UNIFIED AUTH OPTIONS
// ============================================

export const authOptionsSchema = z.union([
  publicAuthOptionsSchema,
  staticAuthOptionsSchema,
  transparentAuthOptionsSchema,
  localAuthSchema,
  remoteAuthSchema,
]);

const AUTH_OPTIONS_SCHEMA_OF_MODE = {
  public: publicAuthOptionsSchema,
  static: staticAuthOptionsSchema,
  transparent: transparentAuthOptionsSchema,
  local: localAuthSchema,
  remote: remoteAuthSchema,
} as const;

/** The member of {@link authOptionsSchema} that parses `options` of this `mode`, so a parser builds only that one (#948). */
export function authOptionsSchemaOfMode(mode: unknown) {
  return typeof mode === 'string' && Object.hasOwn(AUTH_OPTIONS_SCHEMA_OF_MODE, mode)
    ? AUTH_OPTIONS_SCHEMA_OF_MODE[mode as keyof typeof AUTH_OPTIONS_SCHEMA_OF_MODE]
    : undefined;
}

// ============================================
// TYPE EXPORTS
// ============================================

export type AuthOptions = z.infer<typeof authOptionsSchema>;

/**
 * Auth options input type (for user configuration).
 * Uses explicit interface for better IDE autocomplete.
 */
export type AuthOptionsInput = AuthOptionsInterface;
export type AuthMode = 'public' | 'static' | 'transparent' | 'local' | 'remote';
