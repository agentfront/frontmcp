/**
 * SQLite Configuration Schema for SDK
 *
 * Zod schema for SQLite storage options used in FrontMCP config.
 */

import { internalZ as z } from '@frontmcp/lazy-zod';

import type { RawZodShape } from '../../common.types';
import type { SqliteOptionsInterface } from './interfaces';

/**
 * SQLite storage configuration schema.
 */
export const sqliteOptionsSchema = z.object({
  /**
   * Path to the .sqlite database file. **Optional** — when omitted the SDK
   * resolves a default at startup (see `resolveDefaultSqlitePath` in
   * `./resolve.ts`):
   *   - dev + node + non-CLI → `<projectRoot>/dist/sessions.sqlite`
   *   - prod OR CLI mode    → `~/.{info.name}/sessions.sqlite`
   * Set this explicitly to override either default.
   */
  path: z.string().min(1).optional(),

  /**
   * Encryption configuration for at-rest encryption of values.
   */
  encryption: z
    .object({
      /** Secret key material for AES-256-GCM encryption via HKDF-SHA256 */
      secret: z.string().min(1),
      /** What to do with values that a version before 2.0.0 wrote. @default 'refuse' */
      earlierValues: z.enum(['refuse', 'rewrite']).optional(),
    })
    .optional(),

  /**
   * Interval in milliseconds for purging expired keys.
   * @default 60000
   */
  ttlCleanupIntervalMs: z.number().int().positive().optional().default(60000),

  /**
   * Enable WAL mode for better read concurrency.
   * @default true
   */
  walMode: z.boolean().optional().default(true),

  /**
   * Milliseconds a connection waits for a lock held by another process before
   * the write fails with `SQLITE_BUSY`. Left unset here so the storage layer's
   * own default (5000) applies.
   * @default 5000
   */
  busyTimeoutMs: z.number().int().nonnegative().optional(),
} satisfies RawZodShape<SqliteOptionsInterface>);

/**
 * SQLite storage input type (before Zod defaults).
 * Uses explicit interface for better IDE autocomplete.
 */
export type SqliteOptionsInput = SqliteOptionsInterface;

/**
 * SQLite storage output type (after Zod defaults).
 */
export type SqliteOptions = z.infer<typeof sqliteOptionsSchema>;
